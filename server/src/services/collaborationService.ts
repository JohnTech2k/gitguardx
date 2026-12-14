import { AuthenticatedContext } from '../auth/sessionService';
import { ServerConfig } from '../config/env';
import { ValidatedFileActivitySyncPayload, ValidatedPresencePayload } from '../http/validation';
import {
  CleanupResult,
  DeveloperPresenceWithProfile,
  FileActivityWithProfile,
  ITeamRepository,
  RepositoryError,
  WorkspaceMembershipBundle,
} from '../repositories/types';
import { FileOverlapAlert, detectFileOverlaps } from './overlapDetector';

export interface WorkspaceCollaborationState {
  readonly workspace: WorkspaceMembershipBundle['workspace'];
  readonly membership: WorkspaceMembershipBundle['membership'];
  readonly presence: readonly DeveloperPresenceWithProfile[];
  readonly fileActivities: readonly FileActivityWithProfile[];
  readonly overlaps: readonly FileOverlapAlert[];
  readonly heartbeatIntervalSeconds: number;
  readonly generatedAtIso: string;
}

export interface ICollaborationBroadcaster {
  broadcastPresenceIfChanged(
    workspaceId: string,
    presence: DeveloperPresenceWithProfile,
  ): void;
  broadcastOverlapsIfChanged(
    workspaceId: string,
    overlaps: readonly FileOverlapAlert[],
  ): void;
  clearWorkspaceTracking?(workspaceId: string): void;
}

/**
 * Shared Stage 2 collaboration engine invoked identically by WebSocket and REST handlers.
 */
export class CollaborationService {
  private broadcaster: ICollaborationBroadcaster | undefined;

  public constructor(
    private readonly repository: ITeamRepository,
    private readonly config: ServerConfig,
  ) {}

  public setBroadcaster(broadcaster: ICollaborationBroadcaster): void {
    this.broadcaster = broadcaster;
  }

  public async requireActiveWorkspaceMember(
    workspaceId: string,
    developerId: string,
    options: { readonly allowWhenPaused?: boolean } = {},
  ): Promise<WorkspaceMembershipBundle> {
    const bundle = await this.repository.getWorkspaceForMember(workspaceId, developerId);
    if (!bundle) {
      throw new RepositoryError('FORBIDDEN', 'Access denied: not a member of this workspace.');
    }
    if (!options.allowWhenPaused && bundle.membership.sharingPaused) {
      throw new RepositoryError(
        'SHARING_PAUSED',
        'Team sharing is currently paused for your membership in this workspace.',
      );
    }
    return bundle;
  }

  public async getWorkspaceState(
    developerId: string,
    workspaceId: string,
  ): Promise<WorkspaceCollaborationState> {
    const bundle = await this.requireActiveWorkspaceMember(workspaceId, developerId, {
      allowWhenPaused: true,
    });

    const [presence, fileActivities] = await Promise.all([
      this.repository.listPresenceForWorkspace(workspaceId),
      this.repository.listFileActivitiesForWorkspace(workspaceId),
    ]);

    const overlaps = detectFileOverlaps(fileActivities);

    return {
      workspace: bundle.workspace,
      membership: bundle.membership,
      presence,
      fileActivities,
      overlaps,
      heartbeatIntervalSeconds: this.config.heartbeatIntervalSeconds,
      generatedAtIso: new Date().toISOString(),
    };
  }

  public async updatePresence(
    auth: AuthenticatedContext,
    workspaceId: string,
    payload: ValidatedPresencePayload,
  ): Promise<DeveloperPresenceWithProfile> {
    await this.requireActiveWorkspaceMember(workspaceId, auth.developer.id);

    const presence = await this.repository.upsertPresence({
      workspaceId,
      developerId: auth.developer.id,
      clientInstanceId: auth.session.clientInstanceId,
      branchName: payload.branchName,
      branchState: payload.branchState,
      baseBranch: payload.baseBranch,
      headCommitShort: payload.headCommitShort,
      aheadCount: payload.aheadCount,
      behindCount: payload.behindCount,
      status: payload.status,
    });

    this.broadcaster?.broadcastPresenceIfChanged(workspaceId, presence);

    // If a client transitioned to/from offline, active overlap visibility may change.
    const activities = await this.repository.listFileActivitiesForWorkspace(workspaceId);
    const overlaps = detectFileOverlaps(activities);
    this.broadcaster?.broadcastOverlapsIfChanged(workspaceId, overlaps);

    return presence;
  }

  public async recordHeartbeat(
    auth: AuthenticatedContext,
    workspaceId: string,
  ): Promise<DeveloperPresenceWithProfile | null> {
    await this.requireActiveWorkspaceMember(workspaceId, auth.developer.id);

    const updated = await this.repository.touchPresenceHeartbeat(
      workspaceId,
      auth.developer.id,
      auth.session.clientInstanceId,
    );

    if (updated) {
      this.broadcaster?.broadcastPresenceIfChanged(workspaceId, updated);
    }
    return updated;
  }

  public async syncFileActivity(
    auth: AuthenticatedContext,
    workspaceId: string,
    payload: ValidatedFileActivitySyncPayload,
  ): Promise<{
    readonly fileActivities: readonly FileActivityWithProfile[];
    readonly overlaps: readonly FileOverlapAlert[];
  }> {
    await this.requireActiveWorkspaceMember(workspaceId, auth.developer.id);

    const updatedClientFiles = await this.repository.replaceClientFileActivities({
      workspaceId,
      developerId: auth.developer.id,
      clientInstanceId: auth.session.clientInstanceId,
      branchName: payload.branchName,
      files: payload.files,
    });

    const allActivities = await this.repository.listFileActivitiesForWorkspace(workspaceId);
    const overlaps = detectFileOverlaps(allActivities);
    this.broadcaster?.broadcastOverlapsIfChanged(workspaceId, overlaps);

    return {
      fileActivities: updatedClientFiles,
      overlaps,
    };
  }

  public async clearClientActivity(
    auth: AuthenticatedContext,
    workspaceId: string,
  ): Promise<{ readonly overlaps: readonly FileOverlapAlert[] }> {
    await this.requireActiveWorkspaceMember(workspaceId, auth.developer.id, {
      allowWhenPaused: true,
    });

    await this.repository.clearClientActivity(
      workspaceId,
      auth.developer.id,
      auth.session.clientInstanceId,
    );

    const offlinePresence = await this.repository.markPresenceOffline(
      workspaceId,
      auth.developer.id,
      auth.session.clientInstanceId,
    );
    if (offlinePresence) {
      this.broadcaster?.broadcastPresenceIfChanged(workspaceId, offlinePresence);
    }

    const allActivities = await this.repository.listFileActivitiesForWorkspace(workspaceId);
    const overlaps = detectFileOverlaps(allActivities);
    this.broadcaster?.broadcastOverlapsIfChanged(workspaceId, overlaps);

    return { overlaps };
  }

  public async handleClientDisconnect(
    auth: AuthenticatedContext,
    workspaceId: string,
  ): Promise<void> {
    const bundle = await this.repository.getWorkspaceForMember(workspaceId, auth.developer.id);
    if (!bundle) {
      return;
    }

    await this.repository.clearClientActivity(
      workspaceId,
      auth.developer.id,
      auth.session.clientInstanceId,
    );

    const offlinePresence = await this.repository.markPresenceOffline(
      workspaceId,
      auth.developer.id,
      auth.session.clientInstanceId,
    );
    if (offlinePresence) {
      this.broadcaster?.broadcastPresenceIfChanged(workspaceId, offlinePresence);
    }

    const allActivities = await this.repository.listFileActivitiesForWorkspace(workspaceId);
    const overlaps = detectFileOverlaps(allActivities);
    this.broadcaster?.broadcastOverlapsIfChanged(workspaceId, overlaps);
  }

  public async broadcastWorkspaceAfterMembershipChange(workspaceId: string): Promise<void> {
    const [presenceList, activities] = await Promise.all([
      this.repository.listPresenceForWorkspace(workspaceId),
      this.repository.listFileActivitiesForWorkspace(workspaceId),
    ]);
    for (const p of presenceList) {
      this.broadcaster?.broadcastPresenceIfChanged(workspaceId, p);
    }
    this.broadcaster?.broadcastOverlapsIfChanged(workspaceId, detectFileOverlaps(activities));
  }

  public async runCleanupCycle(now: Date = new Date()): Promise<CleanupResult> {
    const result = await this.repository.runRetentionCleanup({
      now,
      presenceIdleSeconds: this.config.presenceIdleSeconds,
      presenceTtlSeconds: this.config.presenceTtlSeconds,
      activityRetentionHours: this.config.activityRetentionHours,
    });

    for (const workspaceId of result.affectedWorkspaceIds) {
      await this.broadcastWorkspaceAfterMembershipChange(workspaceId);
    }

    return result;
  }
}
