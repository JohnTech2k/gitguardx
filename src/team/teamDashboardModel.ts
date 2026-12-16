import {
  TeamActiveBranchView,
  TeamDashboardViewModel,
  TeamDeveloperPresence,
  TeamFileActivityView,
  TeamMemberInstanceView,
  TeamMemberSummaryView,
  TeamOverlapAlertView,
  TeamPathPrivacyMode,
  TeamPresenceStatus,
  TeamSharingOperationalStatus,
  TeamSharingStatusSummary,
  TeamWorkspaceConsent,
  TeamWorkspaceState,
} from '../types/team';
import { redactTeamSecrets } from './teamApiClient';
import { TeamConsentService } from './teamConsentService';

const PRESENCE_RANK: Record<TeamPresenceStatus, number> = {
  online: 0,
  idle: 1,
  offline: 2,
};

const OVERLAP_ADVISORY_NOTICE =
  'Overlap is an early coordination warning only — not proof of a Git merge conflict.';

function formatIdentity(username: string, displayName: string | null): string {
  const cleanUser = `@${username}`;
  if (displayName && displayName.trim().length > 0 && displayName.trim() !== username) {
    return `${displayName.trim()} (${cleanUser})`;
  }
  return cleanUser;
}

function shortInstanceTag(clientInstanceId: string): string {
  const cleaned = clientInstanceId.replace(/^ggx-ide-/, '');
  return cleaned.length > 8 ? cleaned.slice(0, 8) : cleaned;
}

function aggregatePresenceStatus(statuses: readonly TeamPresenceStatus[]): TeamPresenceStatus {
  if (statuses.includes('online')) {
    return 'online';
  }
  if (statuses.includes('idle')) {
    return 'idle';
  }
  return 'offline';
}

function compareIsoDesc(a: string, b: string): number {
  return Date.parse(b) - Date.parse(a);
}

function groupMembersByDeveloper(
  presenceList: readonly TeamDeveloperPresence[],
): TeamMemberSummaryView[] {
  const byDev = new Map<
    string,
    {
      readonly username: string;
      readonly displayName: string | null;
      readonly entries: TeamDeveloperPresence[];
    }
  >();

  for (const entry of presenceList) {
    const existing = byDev.get(entry.developerId);
    if (existing) {
      existing.entries.push(entry);
    } else {
      byDev.set(entry.developerId, {
        username: entry.username,
        displayName: entry.displayName,
        entries: [entry],
      });
    }
  }

  const members: TeamMemberSummaryView[] = [];
  for (const [developerId, group] of byDev.entries()) {
    const sortedEntries = [...group.entries].sort((a, b) => {
      const rankDiff = PRESENCE_RANK[a.status] - PRESENCE_RANK[b.status];
      return rankDiff !== 0 ? rankDiff : compareIsoDesc(a.lastHeartbeatAt, b.lastHeartbeatAt);
    });

    const instances: TeamMemberInstanceView[] = sortedEntries.map((item) => ({
      clientInstanceId: item.clientInstanceId,
      shortInstanceLabel: shortInstanceTag(item.clientInstanceId),
      status: item.status,
      branchName: item.branchName,
      lastHeartbeatAtIso: item.lastHeartbeatAt,
    }));

    const activeBranches = Array.from(new Set(sortedEntries.map((item) => item.branchName)));
    const latestActivity = sortedEntries[0]?.lastHeartbeatAt ?? new Date(0).toISOString();

    members.push({
      developerId,
      identityLabel: formatIdentity(group.username, group.displayName),
      status: aggregatePresenceStatus(sortedEntries.map((e) => e.status)),
      activeBranches,
      lastActivityAtIso: latestActivity,
      instanceCount: instances.length,
      instances,
    });
  }

  return members.sort((a, b) => {
    const rankDiff = PRESENCE_RANK[a.status] - PRESENCE_RANK[b.status];
    return rankDiff !== 0 ? rankDiff : a.identityLabel.localeCompare(b.identityLabel);
  });
}

function mapActiveBranches(
  presenceList: readonly TeamDeveloperPresence[],
): TeamActiveBranchView[] {
  return [...presenceList]
    .sort((a, b) => {
      const rankDiff = PRESENCE_RANK[a.status] - PRESENCE_RANK[b.status];
      return rankDiff !== 0 ? rankDiff : compareIsoDesc(a.lastHeartbeatAt, b.lastHeartbeatAt);
    })
    .map((item) => ({
      developerId: item.developerId,
      developerLabel: formatIdentity(item.username, item.displayName),
      clientInstanceId: item.clientInstanceId,
      shortInstanceLabel: shortInstanceTag(item.clientInstanceId),
      branchName: item.branchName,
      branchState: item.branchState,
      baseBranch: item.baseBranch,
      headCommitShort: item.headCommitShort,
      aheadCount: item.aheadCount,
      behindCount: item.behindCount,
      status: item.status,
      lastActivityAtIso: item.lastHeartbeatAt,
    }));
}

function resolveDisplayFileKey(
  rawKey: string,
  entryIsHashed: boolean,
  workspaceRequiresHmac: boolean,
): { readonly displayKey: string; readonly isHashed: boolean } {
  const hashed = entryIsHashed || rawKey.startsWith('hmac:');
  if (workspaceRequiresHmac && !hashed) {
    // Defense-in-depth: never expose plaintext path when workspace enforces HMAC mode.
    return {
      displayKey: '[Redacted: workspace enforces HMAC blind-index paths]',
      isHashed: true,
    };
  }
  return {
    displayKey: rawKey,
    isHashed: hashed,
  };
}

/**
 * Projects TeamWorkspaceState, consent, and sharing status into a sanitized Webview-safe view model.
 * Never includes tokens, HMAC secret keys, server credentials, source code, or diff content.
 */
export function buildTeamDashboardViewModel(options: {
  readonly teamState: TeamWorkspaceState;
  readonly consent: TeamWorkspaceConsent | null;
  readonly sharingSummary?: TeamSharingStatusSummary;
  readonly hmacKeyAvailable: boolean;
}): TeamDashboardViewModel {
  const { teamState, consent, sharingSummary, hmacKeyAvailable } = options;
  const workspace = teamState.selectedWorkspace;
  const membership = teamState.membership;
  const snapshot = teamState.snapshot;

  const developerLabel =
    teamState.auth.status === 'connected'
      ? formatIdentity(teamState.auth.developer.username, teamState.auth.developer.displayName)
      : null;

  const authMessage =
    teamState.auth.status === 'expired'
      ? redactTeamSecrets(teamState.auth.message)
      : teamState.auth.status === 'disconnected' && teamState.auth.message
        ? redactTeamSecrets(teamState.auth.message)
        : null;

  const privacyMode: TeamPathPrivacyMode = workspace?.hashFilePaths
    ? 'hmac-blind-index'
    : (consent?.pathPrivacyMode ?? 'relative-path');

  const consentEnabled = Boolean(
    workspace && consent && consent.workspaceId === workspace.id && consent.enabled && consent.consentGrantedAtIso,
  );
  const paused = Boolean(membership?.sharingPaused || consent?.paused);

  let operationalStatus: TeamSharingOperationalStatus = sharingSummary?.status ?? 'off';
  if (!teamState.enabled || teamState.auth.status !== 'connected' || !workspace || !consentEnabled) {
    operationalStatus =
      privacyMode === 'hmac-blind-index' && !hmacKeyAvailable && workspace?.hashFilePaths
        ? 'hmac-unavailable'
        : 'off';
  } else if (paused) {
    operationalStatus = 'paused';
  } else if (privacyMode === 'hmac-blind-index' && !hmacKeyAvailable) {
    operationalStatus = 'hmac-unavailable';
  } else if (operationalStatus === 'off') {
    operationalStatus = 'active';
  }

  const disclosure = TeamConsentService.describeSharedMetadata(privacyMode);
  const workspaceRequiresHmac = Boolean(workspace?.hashFilePaths);

  const members = snapshot ? groupMembersByDeveloper(snapshot.presence) : [];
  const activeBranches = snapshot ? mapActiveBranches(snapshot.presence) : [];

  const fileActivities: TeamFileActivityView[] = snapshot
    ? [...snapshot.fileActivities]
        .sort((a, b) => compareIsoDesc(a.updatedAt, b.updatedAt))
        .map((activity) => {
          const safePath = resolveDisplayFileKey(
            activity.filePathKey,
            activity.isHashed,
            workspaceRequiresHmac,
          );
          return {
            displayKey: safePath.displayKey,
            isHashed: safePath.isHashed,
            changeKind: activity.changeKind,
            branchName: activity.branchName,
            developerLabel: formatIdentity(activity.username, activity.displayName),
            scope: activity.scope,
            updatedAtIso: activity.updatedAt,
          };
        })
    : [];

  const overlaps: TeamOverlapAlertView[] = snapshot
    ? snapshot.overlaps.map((alert) => {
        const safePath = resolveDisplayFileKey(
          alert.filePathKey,
          alert.isHashed,
          workspaceRequiresHmac,
        );
        const developers = Array.from(
          new Set(alert.developers.map((d) => formatIdentity(d.username, d.displayName))),
        );
        return {
          severity: alert.severity,
          displayKey: safePath.displayKey,
          isHashed: safePath.isHashed,
          developers,
          branches: alert.branches,
          scopes: alert.scopes,
          reason: alert.reason,
          advisoryNotice: OVERLAP_ADVISORY_NOTICE,
          lastActivityAtIso: alert.lastActivityAtIso,
        };
      })
    : [];

  return {
    enabled: teamState.enabled,
    authStatus: teamState.auth.status,
    developerLabel,
    authMessage,
    connectionStatus: teamState.connectionStatus,
    transportMode: teamState.transportMode,
    selectedWorkspace: workspace
      ? {
          id: workspace.id,
          name: workspace.name,
          role: teamState.role,
          defaultTargetBranch: workspace.defaultTargetBranch,
          hashFilePaths: workspace.hashFilePaths,
        }
      : null,
    availableWorkspaceCount: teamState.availableWorkspaces.length,
    lastSyncAtIso: teamState.lastSyncAtIso,
    connectionError: teamState.errorMessage ? redactTeamSecrets(teamState.errorMessage) : null,
    members,
    activeBranches,
    fileActivities,
    overlaps,
    sharing: {
      operationalStatus,
      consentEnabled,
      paused,
      privacyMode,
      hmacKeyAvailable,
      publishedFileCount: sharingSummary?.publishedFileCount ?? 0,
      lastPublishedAtIso: sharingSummary?.lastPublishedAtIso ?? null,
      lastError: sharingSummary?.lastError ? redactTeamSecrets(sharingSummary.lastError) : null,
      sharedFieldsSummary: disclosure.sharedFields,
      neverSharedSummary: disclosure.neverSharedFields,
    },
  };
}
