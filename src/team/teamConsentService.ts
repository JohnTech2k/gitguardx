import { TeamPathPrivacyMode, TeamWorkspaceConsent } from '../types/team';

export interface ITeamConsentStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

const CONSENT_KEY_PREFIX = 'gitguard.team.consent.';

function isPathPrivacyMode(value: unknown): value is TeamPathPrivacyMode {
  return value === 'relative-path' || value === 'hmac-blind-index';
}

function buildDefaultConsent(workspaceId: string, nowIso: string = new Date().toISOString()): TeamWorkspaceConsent {
  return {
    workspaceId,
    enabled: false,
    paused: false,
    pathPrivacyMode: 'relative-path',
    consentGrantedAtIso: null,
    updatedAtIso: nowIso,
  };
}

function parseStoredConsent(workspaceId: string, raw: unknown): TeamWorkspaceConsent {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return buildDefaultConsent(workspaceId);
  }
  const obj = raw as Record<string, unknown>;
  if (obj.workspaceId !== workspaceId || typeof obj.enabled !== 'boolean') {
    return buildDefaultConsent(workspaceId);
  }

  const consentGrantedAtIso =
    typeof obj.consentGrantedAtIso === 'string' && obj.consentGrantedAtIso.length > 0
      ? obj.consentGrantedAtIso
      : null;

  // Fail closed: consent is only valid if explicitly granted with a recorded timestamp.
  const enabled = obj.enabled === true && consentGrantedAtIso !== null;

  return {
    workspaceId,
    enabled,
    paused: obj.paused === true,
    pathPrivacyMode: isPathPrivacyMode(obj.pathPrivacyMode)
      ? obj.pathPrivacyMode
      : 'relative-path',
    consentGrantedAtIso: enabled ? consentGrantedAtIso : null,
    updatedAtIso:
      typeof obj.updatedAtIso === 'string' && obj.updatedAtIso.length > 0
        ? obj.updatedAtIso
        : new Date().toISOString(),
  };
}

export interface SharedMetadataDisclosure {
  readonly sharedFields: readonly string[];
  readonly neverSharedFields: readonly string[];
  readonly pathModeDescription: string;
}

/**
 * Manages explicit, persistent per-workspace consent for Team activity publishing.
 * Consent is stored separately from team authentication tokens, workspace membership, and user settings,
 * defaults to OFF for every workspace, and never transfers between workspaces.
 */
export class TeamConsentService {
  public constructor(private readonly store: ITeamConsentStore) {}

  public static describeSharedMetadata(mode: TeamPathPrivacyMode): SharedMetadataDisclosure {
    return {
      sharedFields: [
        'Workspace ID, developer profile ID, and client instance ID',
        'Current Git branch name, branch state, target/base branch, and short HEAD commit SHA',
        'Outgoing (ahead) and incoming (behind) commit counts',
        'Active/idle presence status and timestamp',
        mode === 'hmac-blind-index'
          ? 'HMAC-SHA256 blind-index file identifiers (keyed locally; never raw paths)'
          : 'Repository-relative POSIX file paths, change categories (modified/added/deleted/renamed/untracked/conflicted), and scope (working_tree/unpushed_commit)',
      ],
      neverSharedFields: [
        'Source code, file contents, diffs, patches, or editor keystrokes',
        'GitHub tokens, team session tokens, invite codes, or workspace HMAC keys',
        'Files outside the repository or git internal metadata',
      ],
      pathModeDescription:
        mode === 'hmac-blind-index'
          ? 'Strict Privacy (HMAC blind-index file identifiers using out-of-band SecretStorage key)'
          : 'Standard Privacy (explicitly approved repository-relative POSIX file paths)',
    };
  }

  public getConsent(workspaceId: string): TeamWorkspaceConsent {
    const raw = this.store.get<unknown>(`${CONSENT_KEY_PREFIX}${workspaceId}`);
    return parseStoredConsent(workspaceId, raw);
  }

  public hasExplicitConsent(workspaceId: string): boolean {
    const consent = this.getConsent(workspaceId);
    return consent.enabled && consent.consentGrantedAtIso !== null;
  }

  public canPublishForWorkspace(workspaceId: string): boolean {
    const consent = this.getConsent(workspaceId);
    return consent.enabled && !consent.paused && consent.consentGrantedAtIso !== null;
  }

  public async grantConsent(
    workspaceId: string,
    pathPrivacyMode: TeamPathPrivacyMode,
    nowIso: string = new Date().toISOString(),
  ): Promise<TeamWorkspaceConsent> {
    const record: TeamWorkspaceConsent = {
      workspaceId,
      enabled: true,
      paused: false,
      pathPrivacyMode,
      consentGrantedAtIso: nowIso,
      updatedAtIso: nowIso,
    };
    await this.store.update(`${CONSENT_KEY_PREFIX}${workspaceId}`, record);
    return record;
  }

  public async setPaused(
    workspaceId: string,
    paused: boolean,
    nowIso: string = new Date().toISOString(),
  ): Promise<TeamWorkspaceConsent> {
    const current = this.getConsent(workspaceId);
    const updated: TeamWorkspaceConsent = {
      ...current,
      paused,
      updatedAtIso: nowIso,
    };
    await this.store.update(`${CONSENT_KEY_PREFIX}${workspaceId}`, updated);
    return updated;
  }

  public async revokeConsent(
    workspaceId: string,
    nowIso: string = new Date().toISOString(),
  ): Promise<TeamWorkspaceConsent> {
    const current = this.getConsent(workspaceId);
    const updated: TeamWorkspaceConsent = {
      workspaceId,
      enabled: false,
      paused: false,
      pathPrivacyMode: current.pathPrivacyMode,
      consentGrantedAtIso: null,
      updatedAtIso: nowIso,
    };
    await this.store.update(`${CONSENT_KEY_PREFIX}${workspaceId}`, updated);
    return updated;
  }

  public async deleteConsent(workspaceId: string): Promise<void> {
    await this.store.update(`${CONSENT_KEY_PREFIX}${workspaceId}`, undefined);
  }
}
