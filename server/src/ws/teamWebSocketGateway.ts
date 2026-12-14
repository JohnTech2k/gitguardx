import * as http from 'node:http';
import { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { AuthError, AuthenticatedContext, SessionService } from '../auth/sessionService';
import { ServerConfig } from '../config/env';
import {
  FORBIDDEN_QUERY_TOKEN_KEYS,
  isRequestHttps,
} from '../http/requestSecurity';
import { ValidationError, requireUuid, validateWsClientMessage } from '../http/validation';
import { DeveloperPresenceWithProfile, RepositoryError } from '../repositories/types';
import { redactSecrets } from '../security/secrets';
import {
  CollaborationService,
  ICollaborationBroadcaster,
} from '../services/collaborationService';
import { FileOverlapAlert } from '../services/overlapDetector';

interface RoomClient {
  readonly socket: WebSocket;
  readonly workspaceId: string;
  readonly auth: AuthenticatedContext;
  readonly messageTimestampsMs: number[];
  isAlive: boolean;
}

const RATE_WINDOW_MS = 10_000;

function writeUpgradeRejection(socket: Duplex, statusCode: number, reason: string, message: string): void {
  const body = JSON.stringify({ error: reason, message: redactSecrets(message) });
  socket.write(
    `HTTP/1.1 ${statusCode} ${reason}\r\n` +
      'Content-Type: application/json; charset=utf-8\r\n' +
      `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n` +
      'Connection: close\r\n\r\n' +
      body,
  );
  socket.destroy();
}

function sendWsJson(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

function serializePresenceFingerprint(p: DeveloperPresenceWithProfile): string {
  return JSON.stringify([
    p.developerId,
    p.clientInstanceId,
    p.branchName,
    p.branchState,
    p.baseBranch,
    p.headCommitShort,
    p.aheadCount,
    p.behindCount,
    p.status,
  ]);
}

function serializeOverlapsFingerprint(overlaps: readonly FileOverlapAlert[]): string {
  return JSON.stringify(
    overlaps.map((o) => ({
      filePathKey: o.filePathKey,
      severity: o.severity,
      developers: o.developers.map((d) => [
        d.developerId,
        d.branchName,
        d.changeKind,
        d.scope,
      ]),
    })),
  );
}

/**
 * Authenticated WebSocket gateway for workspace presence, file activity, and overlap broadcasts.
 */
export class TeamWebSocketGateway implements ICollaborationBroadcaster {
  private readonly wss: WebSocketServer;
  private readonly rooms = new Map<string, Set<RoomClient>>();
  private readonly lastPresenceByClient = new Map<string, string>();
  private readonly lastOverlapsByWorkspace = new Map<string, string>();
  private readonly pingTimer: NodeJS.Timeout;

  public constructor(
    private readonly httpServer: http.Server,
    private readonly config: ServerConfig,
    private readonly sessionService: SessionService,
    private readonly collaborationService: CollaborationService,
  ) {
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.config.wsMaxPayloadBytes,
    });

    this.collaborationService.setBroadcaster(this);

    this.httpServer.on('upgrade', (req, socket, head) => {
      void this.handleUpgrade(req, socket, head);
    });

    const pingIntervalMs = Math.max(5_000, this.config.heartbeatIntervalSeconds * 1000);
    this.pingTimer = setInterval(() => {
      for (const clients of this.rooms.values()) {
        for (const client of clients) {
          if (!client.isAlive) {
            client.socket.terminate();
            continue;
          }
          client.isAlive = false;
          if (client.socket.readyState === WebSocket.OPEN) {
            client.socket.ping();
          }
        }
      }
    }, pingIntervalMs);
    this.pingTimer.unref();
  }

  public broadcastPresenceIfChanged(
    workspaceId: string,
    presence: DeveloperPresenceWithProfile,
  ): void {
    const key = `${workspaceId}::${presence.developerId}::${presence.clientInstanceId}`;
    const fingerprint = serializePresenceFingerprint(presence);
    if (this.lastPresenceByClient.get(key) === fingerprint) {
      return;
    }
    this.lastPresenceByClient.set(key, fingerprint);
    this.broadcastToRoom(workspaceId, {
      type: 'member_presence_changed',
      payload: presence,
    });
  }

  public broadcastOverlapsIfChanged(
    workspaceId: string,
    overlaps: readonly FileOverlapAlert[],
  ): void {
    const fingerprint = serializeOverlapsFingerprint(overlaps);
    if (this.lastOverlapsByWorkspace.get(workspaceId) === fingerprint) {
      return;
    }
    this.lastOverlapsByWorkspace.set(workspaceId, fingerprint);
    this.broadcastToRoom(workspaceId, {
      type: 'overlap_alerts_updated',
      payload: {
        workspaceId,
        overlaps,
      },
    });
  }

  public disconnectMemberSockets(workspaceId: string, developerId: string, reason: string): void {
    const clients = this.rooms.get(workspaceId);
    if (!clients) {
      return;
    }
    for (const client of clients) {
      if (client.auth.developer.id === developerId) {
        sendWsJson(client.socket, {
          type: 'error',
          code: 'ACCESS_REVOKED',
          message: reason,
        });
        client.socket.close(1008, reason);
      }
    }
  }

  public async close(): Promise<void> {
    clearInterval(this.pingTimer);
    for (const clients of this.rooms.values()) {
      for (const client of clients) {
        client.socket.close(1001, 'Server shutting down');
      }
    }
    this.rooms.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  private broadcastToRoom(workspaceId: string, event: unknown): void {
    const clients = this.rooms.get(workspaceId);
    if (!clients || clients.size === 0) {
      return;
    }
    const serialized = JSON.stringify(event);
    for (const client of clients) {
      if (client.socket.readyState === WebSocket.OPEN) {
        client.socket.send(serialized);
      }
    }
  }

  private async handleUpgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    try {
      const parsedUrl = new URL(req.url ?? '/', 'http://localhost');

      for (const paramKey of parsedUrl.searchParams.keys()) {
        if (FORBIDDEN_QUERY_TOKEN_KEYS.has(paramKey.toLowerCase())) {
          writeUpgradeRejection(
            socket,
            400,
            'FORBIDDEN_QUERY_CREDENTIAL',
            'Authentication credentials must never be passed in WebSocket URLs.',
          );
          return;
        }
      }

      if (!this.config.allowInsecureHttp && !isRequestHttps(req, this.config)) {
        writeUpgradeRejection(
          socket,
          403,
          'WSS_REQUIRED',
          'Secure WSS/HTTPS is required for team WebSocket connections.',
        );
        return;
      }

      const match = /^\/ws\/workspaces\/([^/]+)$/.exec(parsedUrl.pathname);
      if (!match) {
        writeUpgradeRejection(socket, 404, 'NOT_FOUND', 'WebSocket endpoint not found.');
        return;
      }

      const workspaceId = requireUuid(match[1], 'workspaceId');
      const auth = await this.sessionService.authenticateAuthorizationHeader(
        req.headers.authorization,
      );

      await this.collaborationService.requireActiveWorkspaceMember(workspaceId, auth.developer.id);

      this.wss.handleUpgrade(req, socket, head, (ws) => {
        void this.onSocketConnected(ws, workspaceId, auth);
      });
    } catch (error) {
      if (error instanceof ValidationError) {
        writeUpgradeRejection(socket, 400, 'VALIDATION_ERROR', error.message);
        return;
      }
      if (error instanceof AuthError) {
        writeUpgradeRejection(socket, error.statusCode, 'UNAUTHORIZED', error.message);
        return;
      }
      if (error instanceof RepositoryError) {
        const status = error.code === 'FORBIDDEN' || error.code === 'SHARING_PAUSED' ? 403 : 400;
        writeUpgradeRejection(socket, status, error.code, error.message);
        return;
      }
      writeUpgradeRejection(socket, 500, 'INTERNAL_ERROR', 'WebSocket handshake failed.');
    }
  }

  private async onSocketConnected(
    socket: WebSocket,
    workspaceId: string,
    auth: AuthenticatedContext,
  ): Promise<void> {
    const client: RoomClient = {
      socket,
      workspaceId,
      auth,
      messageTimestampsMs: [],
      isAlive: true,
    };

    let room = this.rooms.get(workspaceId);
    if (!room) {
      room = new Set<RoomClient>();
      this.rooms.set(workspaceId, room);
    }
    room.add(client);

    socket.on('pong', () => {
      client.isAlive = true;
    });

    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        sendWsJson(socket, {
          type: 'error',
          code: 'UNSUPPORTED_FRAME',
          message: 'Binary WebSocket frames are not supported.',
        });
        return;
      }
      void this.handleClientMessage(client, data.toString('utf8'));
    });

    socket.on('close', () => {
      void this.handleSocketClosed(client);
    });

    socket.on('error', () => {
      socket.terminate();
    });

    try {
      const snapshot = await this.collaborationService.getWorkspaceState(
        auth.developer.id,
        workspaceId,
      );
      sendWsJson(socket, {
        type: 'workspace_snapshot',
        payload: snapshot,
      });
    } catch (error) {
      const msg = error instanceof Error ? redactSecrets(error.message) : 'Failed to load snapshot.';
      sendWsJson(socket, {
        type: 'error',
        code: 'SNAPSHOT_ERROR',
        message: msg,
      });
      socket.close(1011, 'Snapshot error');
    }
  }

  private isRateLimited(client: RoomClient): boolean {
    const now = Date.now();
    const cutoff = now - RATE_WINDOW_MS;
    while (client.messageTimestampsMs.length > 0 && client.messageTimestampsMs[0] <= cutoff) {
      client.messageTimestampsMs.shift();
    }
    if (client.messageTimestampsMs.length >= this.config.wsMaxMessagesPerWindow) {
      return true;
    }
    client.messageTimestampsMs.push(now);
    return false;
  }

  private async handleClientMessage(client: RoomClient, rawText: string): Promise<void> {
    if (Buffer.byteLength(rawText, 'utf8') > this.config.wsMaxPayloadBytes) {
      sendWsJson(client.socket, {
        type: 'error',
        code: 'PAYLOAD_TOO_LARGE',
        message: 'WebSocket message exceeds maximum allowed size.',
      });
      return;
    }

    if (this.isRateLimited(client)) {
      sendWsJson(client.socket, {
        type: 'error',
        code: 'RATE_LIMITED',
        message: 'WebSocket message rate limit exceeded.',
      });
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      sendWsJson(client.socket, {
        type: 'error',
        code: 'INVALID_JSON',
        message: 'WebSocket message must be valid JSON.',
      });
      return;
    }

    try {
      const message = validateWsClientMessage(parsedJson);
      switch (message.type) {
        case 'presence_update':
          await this.collaborationService.updatePresence(
            client.auth,
            client.workspaceId,
            message.payload,
          );
          break;
        case 'file_activity_sync':
          await this.collaborationService.syncFileActivity(
            client.auth,
            client.workspaceId,
            message.payload,
          );
          break;
        case 'heartbeat':
          await this.collaborationService.recordHeartbeat(client.auth, client.workspaceId);
          break;
        case 'activity_clear':
          await this.collaborationService.clearClientActivity(client.auth, client.workspaceId);
          break;
      }
    } catch (error) {
      if (error instanceof ValidationError) {
        sendWsJson(client.socket, {
          type: 'error',
          code: 'VALIDATION_ERROR',
          message: redactSecrets(error.message),
        });
        return;
      }
      if (error instanceof RepositoryError) {
        sendWsJson(client.socket, {
          type: 'error',
          code: error.code,
          message: redactSecrets(error.message),
        });
        if (error.code === 'FORBIDDEN' || error.code === 'SHARING_PAUSED') {
          client.socket.close(1008, error.code);
        }
        return;
      }
      sendWsJson(client.socket, {
        type: 'error',
        code: 'INTERNAL_ERROR',
        message: 'Failed to process collaboration message.',
      });
    }
  }

  private async handleSocketClosed(client: RoomClient): Promise<void> {
    const room = this.rooms.get(client.workspaceId);
    if (room) {
      room.delete(client);
      if (room.size === 0) {
        this.rooms.delete(client.workspaceId);
      } else {
        // If another open socket exists for the same (developer, clientInstanceId), skip offline cleanup.
        const hasReplacementSocket = Array.from(room).some(
          (other) =>
            other.auth.developer.id === client.auth.developer.id &&
            other.auth.session.clientInstanceId === client.auth.session.clientInstanceId &&
            other.socket.readyState === WebSocket.OPEN,
        );
        if (hasReplacementSocket) {
          return;
        }
      }
    }

    try {
      await this.collaborationService.handleClientDisconnect(client.auth, client.workspaceId);
    } catch {
      // Avoid crashing server on disconnect cleanup errors.
    }
  }
}
