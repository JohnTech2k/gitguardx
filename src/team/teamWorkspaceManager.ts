import {
  TeamConnectionStatus,
  TeamDeveloperPresence,
  TeamOverlapAlert,
  TeamTransportMode,
  TeamWorkspaceBundle,
  TeamWorkspaceInvite,
  TeamWorkspaceState,
} from '../types/team';
import { TeamApiClient, TeamApiError } from './teamApiClient';
import { TeamAuthService } from './teamAuthService';
import { TeamRealtimeClient, mergePresenceIntoSnapshot } from './teamRealtimeClient';

export interface IWorkspaceSelectionStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

export interface TeamRuntimeSettings {
  readonly enabled: boolean;
  readonly serverUrl: string;
  readonly allowLocalHttp: boolean;
  readonly pollingIntervalSeconds: number;
}

export type WorkspaceDeactivateReason =
  | 'pause'
  | 'switch'
  | 'leave'
  | 'disconnect'
  | 'disabled'
  | 'server-changed';

export interface TeamWorkspaceLifecycleHooks {
  readonly onBeforeWorkspaceDeactivate?: (
    workspaceId: string,
    reason: WorkspaceDeactivateReason,
  ) => Promise<void>;
}

const SELECTED_WORKSPACE_STATE_KEY = 'gitguard.team.selectedWorkspaceId';

/**
 * Coordinates team authentication, workspace selection, and realtime/polling subscriptions.
 * Stage 3 intentionally never publishes local branch or file-path activity (reserved for Stage 4).
 */
export class TeamWorkspaceManager {
  private settings: TeamRuntimeSettings;
  private state: TeamWorkspaceState;
  private isDisposed = false;
  private lifecycleHooks: TeamWorkspaceLifecycleHooks = {};
  private readonly stateListeners = new Set<(state: TeamWorkspaceState) => void>();

  public constructor(
    private readonly authService: TeamAuthService,
    private readonly apiClient: TeamApiClient,
    private readonly selectionStore: IWorkspaceSelectionStore,
    initialSettings: TeamRuntimeSettings,
    private readonly onDidChange: (state: TeamWorkspaceState) => void = () => {},
    private readonly realtimeClientFactory: (
      apiClient: TeamApiClient,
      callbacks: ConstructorParameters<typeof TeamRealtimeClient>[1],
    ) => TeamRealtimeClient = (client, callbacks) => new TeamRealtimeClient(client, callbacks),
  ) {
    this.settings = initialSettings;
    this.state = {
      enabled: initialSettings.enabled,
      serverUrl: initialSettings.serverUrl,
      auth: { status: 'disconnected' },
      selectedWorkspace: null,
      membership: null,
      role: null,
      availableWorkspaces: [],
      connectionStatus: 'disconnected',
      transportMode: 'none',
      lastSyncAtIso: null,
      snapshot: null,
      errorMessage: null,
    };

    this.realtimeClient = this.realtimeClientFactory(this.apiClient, {
      onConnectionChange: (status, mode, errorMessage) => {
        this.handleRealtimeConnectionChange(status, mode, errorMessage ?? null);
      },
      onSnapshot: (snapshot) => {
        this.updateState({
          selectedWorkspace: snapshot.workspace,
          membership: snapshot.membership,
          role: snapshot.membership.role,
          snapshot,
          lastSyncAtIso: snapshot.generatedAtIso,
          errorMessage: null,
        });
      },
      onPresenceChanged: (presence) => {
        this.handlePresenceUpdate(presence);
      },
      onOverlapsUpdated: (workspaceId, overlaps) => {
        this.handleOverlapsUpdate(workspaceId, overlaps);
      },
      onAuthRejected: (message) => {
        void this.handleSessionRejected(message);
      },
      onMembershipRejected: (code, message) => {
        void this.handleMembershipRejected(code, message);
      },
    });
  }

  private readonly realtimeClient: TeamRealtimeClient;

  public get currentState(): TeamWorkspaceState {
    return this.state;
  }

  public get currentSettings(): TeamRuntimeSettings {
    return this.settings;
  }

  public setLifecycleHooks(hooks: TeamWorkspaceLifecycleHooks): void {
    this.lifecycleHooks = hooks;
  }

  public onDidChangeState(listener: (state: TeamWorkspaceState) => void): { dispose(): void } {
    if (this.isDisposed) {
      return { dispose: () => {} };
    }
    this.stateListeners.add(listener);
    return {
      dispose: () => {
        this.stateListeners.delete(listener);
      },
    };
  }

  public async initialize(settings: TeamRuntimeSettings): Promise<TeamWorkspaceState> {
    this.settings = settings;
    const auth = await this.authService.restoreSession(settings.serverUrl);

    this.updateState({
      enabled: settings.enabled,
      serverUrl: settings.serverUrl,
      auth,
      errorMessage: auth.status === 'expired' ? auth.message : null,
    });

    if (auth.status === 'connected' && settings.serverUrl) {
      await this.refreshWorkspacesAndConnect();
    } else {
      this.realtimeClient.disconnect();
    }

    return this.state;
  }

  public async applySettings(settings: TeamRuntimeSettings): Promise<TeamWorkspaceState> {
    const serverChanged =
      this.settings.serverUrl !== settings.serverUrl ||
      this.settings.allowLocalHttp !== settings.allowLocalHttp;
    const enabledChanged = this.settings.enabled !== settings.enabled;
    this.settings = settings;

    if (serverChanged) {
      if (this.state.selectedWorkspace) {
        await this.runBeforeDeactivateHook(this.state.selectedWorkspace.id, 'server-changed');
      }
      this.realtimeClient.disconnect();
      return this.initialize(settings);
    }

    this.updateState({
      enabled: settings.enabled,
      serverUrl: settings.serverUrl,
    });

    if (!settings.enabled) {
      if (this.state.selectedWorkspace) {
        await this.runBeforeDeactivateHook(this.state.selectedWorkspace.id, 'disabled');
      }
      this.realtimeClient.disconnect();
      this.updateState({
        connectionStatus: 'disconnected',
        transportMode: 'none',
      });
    } else if (enabledChanged) {
      await this.connectSelectedWorkspaceIfEligible();
    }

    return this.state;
  }

  public async connectAccount(
    serverUrl: string,
    githubToken: string,
    allowLocalHttp: boolean,
  ): Promise<TeamWorkspaceState> {
    const auth = await this.authService.connectWithGitHubToken(
      this.apiClient,
      serverUrl,
      githubToken,
      allowLocalHttp,
    );

    this.settings = {
      ...this.settings,
      serverUrl: serverUrl.trim().replace(/\/+$/, ''),
      allowLocalHttp,
    };

    this.updateState({
      serverUrl: this.settings.serverUrl,
      auth,
      errorMessage: null,
    });

    await this.refreshWorkspacesAndConnect();
    return this.state;
  }

  public async disconnectAccount(): Promise<TeamWorkspaceState> {
    if (this.state.selectedWorkspace) {
      await this.runBeforeDeactivateHook(this.state.selectedWorkspace.id, 'disconnect');
    }
    this.realtimeClient.disconnect();
    const auth = await this.authService.disconnect(this.apiClient, this.settings.allowLocalHttp);
    await this.selectionStore.update(SELECTED_WORKSPACE_STATE_KEY, undefined);

    this.updateState({
      auth,
      selectedWorkspace: null,
      membership: null,
      role: null,
      availableWorkspaces: [],
      connectionStatus: 'disconnected',
      transportMode: 'none',
      snapshot: null,
      lastSyncAtIso: null,
      errorMessage: null,
    });

    return this.state;
  }

  public async listWorkspaces(): Promise<TeamWorkspaceBundle[]> {
    const tokenInfo = await this.requireToken();
    try {
      const bundles = await this.apiClient.listWorkspaces(
        this.settings.serverUrl,
        tokenInfo.token,
        this.settings.allowLocalHttp,
      );
      this.updateState({ availableWorkspaces: bundles, errorMessage: null });
      return bundles;
    } catch (error) {
      await this.handleApiError(error);
      throw error;
    }
  }

  public async createWorkspace(input: {
    readonly name: string;
    readonly repoCanonicalId: string;
    readonly defaultTargetBranch?: string;
    readonly hashFilePaths?: boolean;
  }): Promise<TeamWorkspaceBundle> {
    const tokenInfo = await this.requireToken();
    try {
      const created = await this.apiClient.createWorkspace(
        this.settings.serverUrl,
        tokenInfo.token,
        this.settings.allowLocalHttp,
        input,
      );
      await this.selectWorkspace(created);
      await this.listWorkspaces();
      return created;
    } catch (error) {
      await this.handleApiError(error);
      throw error;
    }
  }

  public async joinWorkspace(input: {
    readonly inviteCode: string;
    readonly expectedRepoCanonicalId?: string;
  }): Promise<TeamWorkspaceBundle> {
    const tokenInfo = await this.requireToken();
    try {
      const joined = await this.apiClient.joinWorkspace(
        this.settings.serverUrl,
        tokenInfo.token,
        this.settings.allowLocalHttp,
        input,
      );
      await this.selectWorkspace(joined);
      await this.listWorkspaces();
      return joined;
    } catch (error) {
      await this.handleApiError(error);
      throw error;
    }
  }

  public async switchWorkspace(workspaceId: string): Promise<TeamWorkspaceBundle> {
    const tokenInfo = await this.requireToken();
    try {
      const bundle = await this.apiClient.getWorkspace(
        this.settings.serverUrl,
        tokenInfo.token,
        this.settings.allowLocalHttp,
        workspaceId,
      );
      await this.selectWorkspace(bundle);
      return bundle;
    } catch (error) {
      await this.handleApiError(error);
      throw error;
    }
  }

  public async createInvite(
    options: { readonly expiresInMinutes?: number; readonly maxUses?: number } = {},
  ): Promise<{ readonly invite: TeamWorkspaceInvite; readonly inviteCode: string }> {
    const tokenInfo = await this.requireToken();
    const workspace = this.state.selectedWorkspace;
    if (!workspace) {
      throw new TeamApiError('validation', 400, null, 'No active team workspace selected.');
    }

    try {
      return await this.apiClient.createInvite(
        this.settings.serverUrl,
        tokenInfo.token,
        this.settings.allowLocalHttp,
        workspace.id,
        options,
      );
    } catch (error) {
      await this.handleApiError(error);
      throw error;
    }
  }

  public async setSharingPaused(sharingPaused: boolean): Promise<TeamWorkspaceState> {
    const tokenInfo = await this.requireToken();
    const workspace = this.state.selectedWorkspace;
    if (!workspace) {
      throw new TeamApiError('validation', 400, null, 'No active team workspace selected.');
    }

    try {
      if (sharingPaused) {
        await this.runBeforeDeactivateHook(workspace.id, 'pause');
      }
      const membership = await this.apiClient.setSharingPaused(
        this.settings.serverUrl,
        tokenInfo.token,
        this.settings.allowLocalHttp,
        workspace.id,
        sharingPaused,
      );

      this.updateState({
        membership,
        role: membership.role,
        connectionStatus: sharingPaused ? 'paused' : this.state.connectionStatus,
        errorMessage: null,
      });

      if (sharingPaused) {
        this.realtimeClient.disconnect();
        this.updateState({ connectionStatus: 'paused', transportMode: 'none' });
      } else {
        await this.connectSelectedWorkspaceIfEligible();
      }

      return this.state;
    } catch (error) {
      await this.handleApiError(error);
      throw error;
    }
  }

  public async leaveSelectedWorkspace(): Promise<TeamWorkspaceState> {
    const tokenInfo = await this.requireToken();
    const workspace = this.state.selectedWorkspace;
    if (!workspace) {
      throw new TeamApiError('validation', 400, null, 'No active team workspace selected.');
    }

    try {
      await this.runBeforeDeactivateHook(workspace.id, 'leave');
      this.realtimeClient.disconnect();
      await this.apiClient.leaveWorkspace(
        this.settings.serverUrl,
        tokenInfo.token,
        this.settings.allowLocalHttp,
        workspace.id,
      );
      await this.selectionStore.update(SELECTED_WORKSPACE_STATE_KEY, undefined);

      const remaining = this.state.availableWorkspaces.filter(
        (b) => b.workspace.id !== workspace.id,
      );
      this.updateState({
        selectedWorkspace: null,
        membership: null,
        role: null,
        availableWorkspaces: remaining,
        connectionStatus: 'disconnected',
        transportMode: 'none',
        snapshot: null,
        errorMessage: null,
      });

      return this.state;
    } catch (error) {
      await this.handleApiError(error);
      throw error;
    }
  }

  public dispose(): void {
    this.isDisposed = true;
    this.stateListeners.clear();
    this.realtimeClient.dispose();
  }

  private async refreshWorkspacesAndConnect(): Promise<void> {
    try {
      const bundles = await this.listWorkspaces();
      const savedId = this.selectionStore.get<string>(SELECTED_WORKSPACE_STATE_KEY);
      const matched =
        (savedId ? bundles.find((b) => b.workspace.id === savedId) : undefined) ?? null;

      if (matched) {
        await this.selectWorkspace(matched);
      } else {
        this.realtimeClient.disconnect();
        this.updateState({
          selectedWorkspace: null,
          membership: null,
          role: null,
          snapshot: null,
          connectionStatus: 'disconnected',
          transportMode: 'none',
        });
      }
    } catch {
      // Error state already updated in handleApiError.
    }
  }

  private async selectWorkspace(bundle: TeamWorkspaceBundle): Promise<void> {
    const previousId = this.state.selectedWorkspace?.id;
    if (previousId && previousId !== bundle.workspace.id) {
      await this.runBeforeDeactivateHook(previousId, 'switch');
    }
    await this.selectionStore.update(SELECTED_WORKSPACE_STATE_KEY, bundle.workspace.id);
    this.updateState({
      selectedWorkspace: bundle.workspace,
      membership: bundle.membership,
      role: bundle.membership.role,
      connectionStatus: bundle.membership.sharingPaused ? 'paused' : 'disconnected',
      snapshot: null,
      errorMessage: null,
    });
    await this.connectSelectedWorkspaceIfEligible();
  }

  private async connectSelectedWorkspaceIfEligible(): Promise<void> {
    if (
      this.isDisposed ||
      !this.settings.enabled ||
      !this.settings.serverUrl ||
      !this.state.selectedWorkspace ||
      !this.state.membership
    ) {
      return;
    }

    if (this.state.membership.sharingPaused) {
      this.realtimeClient.disconnect();
      this.updateState({ connectionStatus: 'paused', transportMode: 'none' });
      return;
    }

    const workspaceId = this.state.selectedWorkspace.id;
    await this.realtimeClient.connect({
      serverUrl: this.settings.serverUrl,
      workspaceId,
      allowLocalHttp: this.settings.allowLocalHttp,
      pollingIntervalSeconds: this.settings.pollingIntervalSeconds,
      getAccessToken: async () => {
        const valid = await this.authService.getValidAccessToken(this.settings.serverUrl);
        return valid?.token ?? null;
      },
    });
  }

  private handleRealtimeConnectionChange(
    status: TeamConnectionStatus,
    mode: TeamTransportMode,
    errorMessage: string | null,
  ): void {
    const resolvedStatus =
      this.state.membership?.sharingPaused && status === 'disconnected' ? 'paused' : status;
    this.updateState({
      connectionStatus: resolvedStatus,
      transportMode: mode,
      errorMessage,
    });
  }

  private handlePresenceUpdate(presence: TeamDeveloperPresence): void {
    if (!this.state.snapshot || this.state.selectedWorkspace?.id !== presence.workspaceId) {
      return;
    }
    this.updateState({
      snapshot: mergePresenceIntoSnapshot(this.state.snapshot, presence),
      lastSyncAtIso: new Date().toISOString(),
    });
  }

  private handleOverlapsUpdate(
    workspaceId: string,
    overlaps: readonly TeamOverlapAlert[],
  ): void {
    if (!this.state.snapshot || this.state.selectedWorkspace?.id !== workspaceId) {
      return;
    }
    this.updateState({
      snapshot: {
        ...this.state.snapshot,
        overlaps,
      },
      lastSyncAtIso: new Date().toISOString(),
    });
  }

  private async handleSessionRejected(message: string): Promise<void> {
    const expiredAuth = await this.authService.markSessionExpiredOrRevoked();
    this.updateState({
      auth: expiredAuth,
      connectionStatus: 'error',
      transportMode: 'none',
      errorMessage: message,
    });
  }

  private async handleMembershipRejected(code: string | null, message: string): Promise<void> {
    // Re-check workspace membership after access/auth rejection.
    try {
      const tokenInfo = await this.authService.getValidAccessToken(this.settings.serverUrl);
      if (tokenInfo && this.state.selectedWorkspace) {
        const refreshed = await this.apiClient.getWorkspace(
          this.settings.serverUrl,
          tokenInfo.token,
          this.settings.allowLocalHttp,
          this.state.selectedWorkspace.id,
        );
        this.updateState({
          selectedWorkspace: refreshed.workspace,
          membership: refreshed.membership,
          role: refreshed.membership.role,
          connectionStatus: refreshed.membership.sharingPaused ? 'paused' : 'error',
          transportMode: 'none',
          errorMessage: refreshed.membership.sharingPaused ? null : message,
        });
        return;
      }
    } catch {
      // Membership removed or forbidden.
    }

    this.updateState({
      connectionStatus: code === 'SHARING_PAUSED' ? 'paused' : 'error',
      transportMode: 'none',
      errorMessage: message,
    });
  }

  private async requireToken(): Promise<{ readonly token: string }> {
    if (!this.settings.serverUrl) {
      throw new TeamApiError(
        'invalid-url',
        0,
        null,
        'Configure gitguard.team.serverUrl before using team features.',
      );
    }

    const valid = await this.authService.getValidAccessToken(this.settings.serverUrl);
    if (!valid) {
      const expired = await this.authService.restoreSession(this.settings.serverUrl);
      this.updateState({ auth: expired });
      throw new TeamApiError(
        'unauthorized',
        401,
        'UNAUTHORIZED',
        expired.status === 'expired'
          ? expired.message
          : 'Connect your team account first.',
      );
    }

    return { token: valid.token };
  }

  private async handleApiError(error: unknown): Promise<void> {
    if (error instanceof TeamApiError) {
      if (error.kind === 'unauthorized') {
        this.realtimeClient.disconnect();
        await this.handleSessionRejected(error.message);
        return;
      }
      if (error.kind === 'sharing-paused') {
        this.realtimeClient.disconnect();
        this.updateState({
          connectionStatus: 'paused',
          transportMode: 'none',
          errorMessage: error.message,
        });
        return;
      }
      this.updateState({ errorMessage: error.message });
    }
  }

  private async runBeforeDeactivateHook(
    workspaceId: string,
    reason: WorkspaceDeactivateReason,
  ): Promise<void> {
    try {
      await this.lifecycleHooks.onBeforeWorkspaceDeactivate?.(workspaceId, reason);
    } catch {
      // Never allow cleanup hook failure to block workspace switching, pausing, or leaving.
    }
  }

  private updateState(partial: Partial<TeamWorkspaceState>): void {
    this.state = {
      ...this.state,
      ...partial,
    };
    this.onDidChange(this.state);
    for (const listener of Array.from(this.stateListeners)) {
      if (this.isDisposed) {
        break;
      }
      try {
        listener(this.state);
      } catch {
        // Never allow a UI listener failure to break state synchronization.
      }
    }
  }
}
