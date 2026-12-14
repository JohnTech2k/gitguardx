import WebSocket from 'ws';
import {
  TeamConnectionStatus,
  TeamDeveloperPresence,
  TeamOverlapAlert,
  TeamTransportMode,
  TeamWorkspaceSnapshot,
} from '../types/team';
import {
  TeamApiClient,
  TeamApiError,
  buildTeamWebSocketUrl,
  redactTeamSecrets,
} from './teamApiClient';

export interface IRealtimeSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onOpen(handler: () => void): void;
  onMessage(handler: (raw: string) => void): void;
  onClose(handler: (code: number, reason: string) => void): void;
  onError(handler: (error: Error) => void): void;
  onUnexpectedResponse(handler: (statusCode: number) => void): void;
}

export type WebSocketFactory = (
  wsUrl: string,
  headers: Readonly<Record<string, string>>,
) => IRealtimeSocket;

export interface RealtimeConnectTarget {
  readonly serverUrl: string;
  readonly workspaceId: string;
  readonly allowLocalHttp: boolean;
  readonly getAccessToken: () => Promise<string | null>;
  readonly pollingIntervalSeconds: number;
}

export interface RealtimeCallbacks {
  readonly onConnectionChange: (
    status: TeamConnectionStatus,
    mode: TeamTransportMode,
    errorMessage?: string | null,
  ) => void;
  readonly onSnapshot: (snapshot: TeamWorkspaceSnapshot) => void;
  readonly onPresenceChanged: (presence: TeamDeveloperPresence) => void;
  readonly onOverlapsUpdated: (workspaceId: string, overlaps: readonly TeamOverlapAlert[]) => void;
  readonly onAuthRejected: (message: string) => void;
  readonly onMembershipRejected: (code: string | null, message: string) => void;
  readonly onProtocolWarning?: (message: string) => void;
}

export interface RealtimeTimingOptions {
  readonly baseReconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
  readonly maxWsReconnectAttempts?: number;
  readonly randomFn?: () => number;
}

const WS_READY_STATE_OPEN = 1;

function createDefaultWsFactory(): WebSocketFactory {
  return (wsUrl, headers) => {
    const socket = new WebSocket(wsUrl, { headers });
    return {
      get readyState() {
        return socket.readyState;
      },
      send: (data) => socket.send(data),
      close: (code, reason) => socket.close(code, reason),
      onOpen: (handler) => socket.on('open', handler),
      onMessage: (handler) => socket.on('message', (data) => handler(data.toString('utf8'))),
      onClose: (handler) =>
        socket.on('close', (code, reason) => handler(code, reason.toString('utf8'))),
      onError: (handler) => socket.on('error', handler),
      onUnexpectedResponse: (handler) =>
        socket.on('unexpected-response', (_req, res) => handler(res.statusCode ?? 0)),
    };
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function mergePresenceIntoSnapshot(
  snapshot: TeamWorkspaceSnapshot,
  updated: TeamDeveloperPresence,
): TeamWorkspaceSnapshot {
  const idx = snapshot.presence.findIndex(
    (p) =>
      p.developerId === updated.developerId &&
      p.clientInstanceId === updated.clientInstanceId,
  );
  const nextPresence = [...snapshot.presence];
  if (idx >= 0) {
    nextPresence[idx] = updated;
  } else {
    nextPresence.unshift(updated);
  }
  return {
    ...snapshot,
    presence: nextPresence,
  };
}

export { mergePresenceIntoSnapshot };

/**
 * Manages authenticated WebSocket subscription to a workspace room with exponential backoff,
 * duplicate-connection prevention, heartbeat maintenance, and REST polling fallback.
 */
export class TeamRealtimeClient {
  private readonly wsFactory: WebSocketFactory;
  private readonly baseReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly maxWsReconnectAttempts: number;
  private readonly randomFn: () => number;

  private activeTarget: RealtimeConnectTarget | null = null;
  private activeTargetKey: string | null = null;
  private socket: IRealtimeSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private pollingTimer: NodeJS.Timeout | undefined;
  private reconnectAttempt = 0;
  private isConnecting = false;
  private isDisposed = false;
  private transportMode: TeamTransportMode = 'none';
  private connectionGeneration = 0;

  public constructor(
    private readonly apiClient: TeamApiClient,
    private readonly callbacks: RealtimeCallbacks,
    wsFactory?: WebSocketFactory,
    timing: RealtimeTimingOptions = {},
  ) {
    this.wsFactory = wsFactory ?? createDefaultWsFactory();
    this.baseReconnectDelayMs = timing.baseReconnectDelayMs ?? 1000;
    this.maxReconnectDelayMs = timing.maxReconnectDelayMs ?? 30_000;
    this.maxWsReconnectAttempts = timing.maxWsReconnectAttempts ?? 3;
    this.randomFn = timing.randomFn ?? Math.random;
  }

  public get currentMode(): TeamTransportMode {
    return this.transportMode;
  }

  public async connect(target: RealtimeConnectTarget): Promise<void> {
    if (this.isDisposed) {
      return;
    }

    const targetKey = `${target.serverUrl}::${target.workspaceId}`;
    if (
      this.activeTargetKey === targetKey &&
      (this.isConnecting ||
        (this.socket && this.socket.readyState === WS_READY_STATE_OPEN) ||
        this.transportMode === 'polling')
    ) {
      return;
    }

    this.disconnect();
    this.activeTarget = target;
    this.activeTargetKey = targetKey;
    this.reconnectAttempt = 0;

    await this.attemptWebSocketConnect();
  }

  public disconnect(): void {
    this.connectionGeneration += 1;
    this.activeTarget = null;
    this.activeTargetKey = null;
    this.isConnecting = false;
    this.reconnectAttempt = 0;
    this.transportMode = 'none';
    this.clearAllTimers();
    this.closeActiveSocket();
    this.callbacks.onConnectionChange('disconnected', 'none', null);
  }

  public dispose(): void {
    this.isDisposed = true;
    this.disconnect();
  }

  private clearAllTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.pollingTimer) {
      clearInterval(this.pollingTimer);
      this.pollingTimer = undefined;
    }
  }

  private closeActiveSocket(): void {
    if (this.socket) {
      try {
        this.socket.close(1000, 'Client closing connection');
      } catch {
        // Ignore close errors during teardown.
      }
      this.socket = null;
    }
  }

  private async attemptWebSocketConnect(): Promise<void> {
    if (this.isDisposed || !this.activeTarget) {
      return;
    }

    const target = this.activeTarget;
    const generation = ++this.connectionGeneration;
    this.isConnecting = true;
    this.transportMode = 'websocket';
    this.callbacks.onConnectionChange(
      this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
      'websocket',
      null,
    );

    let wsUrl: string;
    try {
      wsUrl = buildTeamWebSocketUrl(target.serverUrl, target.workspaceId, target.allowLocalHttp);
    } catch (error) {
      this.isConnecting = false;
      const msg = error instanceof Error ? error.message : 'Invalid WebSocket URL.';
      this.callbacks.onConnectionChange('error', 'none', redactTeamSecrets(msg));
      return;
    }

    const token = await target.getAccessToken();
    if (generation !== this.connectionGeneration || this.isDisposed || !this.activeTarget) {
      return;
    }
    if (!token) {
      this.isConnecting = false;
      this.disconnect();
      this.callbacks.onAuthRejected('No valid team session token available.');
      return;
    }

    let unexpectedHttpStatus: number | null = null;
    const ws = this.wsFactory(wsUrl, {
      Authorization: `Bearer ${token}`,
      'User-Agent': 'GuitGuardX-Antigravity-Extension',
    });
    this.socket = ws;

    ws.onOpen(() => {
      if (generation !== this.connectionGeneration || this.isDisposed) {
        ws.close(1000);
        return;
      }
      this.isConnecting = false;
      this.reconnectAttempt = 0;
      this.callbacks.onConnectionChange('connected-ws', 'websocket', null);
    });

    ws.onMessage((raw) => {
      if (generation !== this.connectionGeneration || this.isDisposed) {
        return;
      }
      this.handleServerMessage(raw, token);
    });

    ws.onUnexpectedResponse((statusCode) => {
      unexpectedHttpStatus = statusCode;
    });

    ws.onError(() => {
      // Handled in onClose to avoid double reconnect scheduling.
    });

    ws.onClose((code, reason) => {
      if (generation !== this.connectionGeneration || this.isDisposed) {
        return;
      }
      this.isConnecting = false;
      this.socket = null;
      this.stopHeartbeatTimer();

      if (unexpectedHttpStatus === 401) {
        this.disconnect();
        this.callbacks.onAuthRejected('Team session rejected (401). Please reconnect.');
        return;
      }

      if (unexpectedHttpStatus === 403 || code === 1008) {
        const safeReason = redactTeamSecrets(
          reason || 'Workspace membership or sharing access rejected.',
          [token],
        );
        this.disconnect();
        this.callbacks.onMembershipRejected(
          reason === 'SHARING_PAUSED' ? 'SHARING_PAUSED' : null,
          safeReason,
        );
        return;
      }

      if (code === 1000) {
        return;
      }

      this.scheduleReconnectOrFallback();
    });
  }

  private handleServerMessage(rawText: string, token: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      this.callbacks.onProtocolWarning?.('Ignored malformed WebSocket JSON message.');
      return;
    }

    if (!isObject(parsed) || typeof parsed.type !== 'string') {
      this.callbacks.onProtocolWarning?.('Ignored invalid WebSocket envelope.');
      return;
    }

    switch (parsed.type) {
      case 'workspace_snapshot': {
        if (!isObject(parsed.payload) || !Array.isArray(parsed.payload.presence)) {
          this.callbacks.onProtocolWarning?.('Ignored malformed workspace_snapshot payload.');
          return;
        }
        const snapshot = parsed.payload as unknown as TeamWorkspaceSnapshot;
        this.startHeartbeatTimer(snapshot.heartbeatIntervalSeconds);
        this.callbacks.onSnapshot(snapshot);
        break;
      }
      case 'member_presence_changed': {
        if (
          !isObject(parsed.payload) ||
          typeof parsed.payload.developerId !== 'string' ||
          typeof parsed.payload.clientInstanceId !== 'string'
        ) {
          this.callbacks.onProtocolWarning?.('Ignored malformed member_presence_changed payload.');
          return;
        }
        this.callbacks.onPresenceChanged(parsed.payload as unknown as TeamDeveloperPresence);
        break;
      }
      case 'overlap_alerts_updated': {
        if (
          !isObject(parsed.payload) ||
          typeof parsed.payload.workspaceId !== 'string' ||
          !Array.isArray(parsed.payload.overlaps)
        ) {
          this.callbacks.onProtocolWarning?.('Ignored malformed overlap_alerts_updated payload.');
          return;
        }
        this.callbacks.onOverlapsUpdated(
          parsed.payload.workspaceId,
          parsed.payload.overlaps as TeamOverlapAlert[],
        );
        break;
      }
      case 'error': {
        const code = typeof parsed.code === 'string' ? parsed.code : null;
        const msg =
          typeof parsed.message === 'string'
            ? redactTeamSecrets(parsed.message, [token])
            : 'Team WebSocket error.';
        if (code === 'ACCESS_REVOKED' || code === 'SHARING_PAUSED' || code === 'FORBIDDEN') {
          this.disconnect();
          this.callbacks.onMembershipRejected(code, msg);
          return;
        }
        this.callbacks.onProtocolWarning?.(msg);
        break;
      }
      default:
        this.callbacks.onProtocolWarning?.(`Ignored unknown WebSocket event "${parsed.type}".`);
    }
  }

  private startHeartbeatTimer(heartbeatIntervalSeconds: number): void {
    this.stopHeartbeatTimer();
    const intervalMs = Math.max(5_000, (heartbeatIntervalSeconds || 30) * 1000);
    this.heartbeatTimer = setInterval(() => {
      if (this.socket && this.socket.readyState === WS_READY_STATE_OPEN) {
        this.socket.send(JSON.stringify({ type: 'heartbeat' }));
      }
    }, intervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeatTimer(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private scheduleReconnectOrFallback(): void {
    if (this.isDisposed || !this.activeTarget) {
      return;
    }

    if (this.reconnectAttempt >= this.maxWsReconnectAttempts) {
      this.startPollingFallback();
      return;
    }

    const expDelay = Math.min(
      this.maxReconnectDelayMs,
      this.baseReconnectDelayMs * Math.pow(2, this.reconnectAttempt),
    );
    const jitter = Math.floor(this.randomFn() * Math.max(50, expDelay * 0.25));
    const delayMs = expDelay + jitter;
    this.reconnectAttempt += 1;

    this.callbacks.onConnectionChange('reconnecting', 'websocket', null);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.attemptWebSocketConnect();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private startPollingFallback(): void {
    if (this.isDisposed || !this.activeTarget) {
      return;
    }

    const target = this.activeTarget;
    const generation = ++this.connectionGeneration;
    this.transportMode = 'polling';
    this.callbacks.onConnectionChange('connected-polling', 'polling', null);

    const pollOnce = async (): Promise<void> => {
      if (this.isDisposed || generation !== this.connectionGeneration || !this.activeTarget) {
        return;
      }
      const token = await target.getAccessToken();
      if (!token) {
        this.disconnect();
        this.callbacks.onAuthRejected('Team session expired during polling.');
        return;
      }

      try {
        const snapshot = await this.apiClient.getWorkspaceState(
          target.serverUrl,
          token,
          target.allowLocalHttp,
          target.workspaceId,
        );
        if (generation !== this.connectionGeneration || this.isDisposed) {
          return;
        }
        this.callbacks.onConnectionChange('connected-polling', 'polling', null);
        this.callbacks.onSnapshot(snapshot);
      } catch (error) {
        if (generation !== this.connectionGeneration || this.isDisposed) {
          return;
        }
        if (error instanceof TeamApiError) {
          if (error.kind === 'unauthorized') {
            this.disconnect();
            this.callbacks.onAuthRejected(error.message);
            return;
          }
          if (error.kind === 'forbidden' || error.kind === 'sharing-paused') {
            this.disconnect();
            this.callbacks.onMembershipRejected(error.serverCode, error.message);
            return;
          }
          this.callbacks.onConnectionChange('error', 'polling', error.message);
          return;
        }
        this.callbacks.onConnectionChange(
          'error',
          'polling',
          'Team polling failed due to a network error.',
        );
      }
    };

    void pollOnce();
    const pollMs = Math.max(10_000, target.pollingIntervalSeconds * 1000);
    this.pollingTimer = setInterval(() => {
      void pollOnce();
    }, pollMs);
    this.pollingTimer.unref?.();
  }
}
