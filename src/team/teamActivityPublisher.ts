import { IGitExecutor } from '../git/gitExecutor';
import { RepositorySnapshot, WorkingTreeFileChange } from '../types/git';
import {
  ITeamBlindIndexKeyStore,
  TeamFileActivityInputItem,
  TeamFileActivitySyncPayload,
  TeamFileChangeKind,
  TeamPathPrivacyMode,
  TeamPresenceUpdatePayload,
  TeamSharingOperationalStatus,
  TeamSharingStatusSummary,
  TeamWorkspaceState,
} from '../types/team';
import { TeamApiClient, TeamApiError, redactTeamSecrets } from './teamApiClient';
import { TeamAuthService } from './teamAuthService';
import { TeamConsentService } from './teamConsentService';
import {
  MAX_FILES_PER_ACTIVITY_SYNC,
  RawActivityCandidate,
  buildPrivateFileActivityItems,
  mapGitChangeKindToTeamKind,
  sanitizeOptionalBaseBranch,
  sanitizeTeamBranchName,
} from './teamPathPrivacy';

export interface TeamActivityPublisherOptions {
  readonly debounceMs?: number;
  readonly minPublishIntervalMs?: number;
  readonly maxFilesPerSync?: number;
  readonly retryDelaysMs?: readonly number[];
  readonly getAllowLocalHttp?: () => boolean;
  readonly presenceStatusProvider?: () => 'online' | 'idle';
  readonly onStatusChange?: (summary: TeamSharingStatusSummary) => void;
  readonly onAuthOrMembershipError?: (error: TeamApiError) => void;
}

const DEFAULT_DEBOUNCE_MS = 400;
const DEFAULT_MIN_PUBLISH_INTERVAL_MS = 1500;
const DEFAULT_RETRY_DELAYS_MS = [500, 1500];

/**
 * Parses `git diff --name-status -z --no-ext-diff <range>` output into repo-relative
 * candidate file changes without collecting diffs, patches, or file contents.
 */
export function parseGitDiffNameStatusZ(rawOutput: string): RawActivityCandidate[] {
  if (!rawOutput) {
    return [];
  }

  const tokens = rawOutput.split('\0');
  const results: RawActivityCandidate[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const statusToken = tokens[i];
    if (!statusToken) {
      continue;
    }

    const code = statusToken[0];
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 2;
      if (newPath) {
        results.push({
          rawPath: newPath,
          changeKind: code === 'R' ? 'renamed' : 'added',
          scope: 'unpushed_commit',
        });
      } else if (oldPath) {
        results.push({
          rawPath: oldPath,
          changeKind: code === 'R' ? 'renamed' : 'added',
          scope: 'unpushed_commit',
        });
      }
      continue;
    }

    const filePath = tokens[i + 1];
    i += 1;
    if (!filePath) {
      continue;
    }

    let changeKind: TeamFileChangeKind = 'modified';
    if (code === 'A') {
      changeKind = 'added';
    } else if (code === 'D') {
      changeKind = 'deleted';
    } else if (code === 'U') {
      changeKind = 'conflicted';
    }

    results.push({
      rawPath: filePath,
      changeKind,
      scope: 'unpushed_commit',
    });
  }

  return results;
}

function buildStrictPresencePayload(
  snapshot: RepositorySnapshot,
  defaultTargetBranch: string,
  status: 'online' | 'idle',
): TeamPresenceUpdatePayload {
  const branchName = sanitizeTeamBranchName(
    snapshot.branchName,
    snapshot.branchState,
    snapshot.headCommitShort,
  );
  const upstreamSanitized = sanitizeOptionalBaseBranch(snapshot.remote.upstreamName);
  const targetSanitized = sanitizeOptionalBaseBranch(defaultTargetBranch);

  const headCommitShort =
    snapshot.headCommitShort && /^[0-9a-f]{4,40}$/i.test(snapshot.headCommitShort)
      ? snapshot.headCommitShort.slice(0, 7).toLowerCase()
      : null;

  return {
    branchName,
    branchState: snapshot.branchState,
    baseBranch: upstreamSanitized ?? targetSanitized,
    headCommitShort,
    aheadCount: Math.max(0, snapshot.remote.aheadCount ?? 0),
    behindCount: Math.max(0, snapshot.remote.behindCount ?? 0),
    status,
  };
}

function buildStrictActivityPayload(
  branchName: string,
  files: readonly TeamFileActivityInputItem[],
): TeamFileActivitySyncPayload {
  return {
    branchName,
    files: files.map((item) => ({
      pathKey: item.pathKey,
      isHashed: item.isHashed,
      changeKind: item.changeKind,
      scope: item.scope,
    })),
  };
}

function workingTreeToCandidates(files: readonly WorkingTreeFileChange[]): RawActivityCandidate[] {
  return files.map((file) => ({
    rawPath: file.path,
    changeKind: mapGitChangeKindToTeamKind(file.kind),
    scope: 'working_tree',
  }));
}

function priorityScore(candidate: RawActivityCandidate): number {
  if (candidate.scope === 'working_tree') {
    return candidate.changeKind === 'conflicted' ? 0 : 1;
  }
  return 2;
}

/**
 * Explicit-consent Team Activity Publisher.
 * Publishes strictly allowlisted branch presence and path-level metadata (or HMAC blind-index keys)
 * when and only when the user has explicitly granted active consent for the selected workspace.
 * Never transmits source code, file contents, diffs, patches, keystrokes, or tokens.
 */
export class TeamActivityPublisher {
  private readonly debounceMs: number;
  private readonly minPublishIntervalMs: number;
  private readonly maxFilesPerSync: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly getAllowLocalHttp: () => boolean;
  private readonly presenceStatusProvider: () => 'online' | 'idle';
  private readonly onStatusChange: (summary: TeamSharingStatusSummary) => void;
  private readonly onAuthOrMembershipError?: (error: TeamApiError) => void;

  private debounceTimer: NodeJS.Timeout | undefined;
  private throttleTimer: NodeJS.Timeout | undefined;
  private retryTimer: NodeJS.Timeout | undefined;

  private isDisposed = false;
  private generation = 0;
  private latestSnapshot: RepositorySnapshot | null = null;
  private lastPublishCompletedAtMs = 0;
  private isPublishing = false;
  private pendingResync = false;
  private inFlightPublishPromise: Promise<boolean> | null = null;

  private lastPublishedWorkspaceId: string | null = null;
  private lastPublishedFingerprint: string | null = null;
  private hasPublishedFilesForCurrentWorkspace = false;

  private statusSummary: TeamSharingStatusSummary = {
    status: 'off',
    workspaceName: null,
    pathPrivacyMode: null,
    lastPublishedAtIso: null,
    publishedFileCount: 0,
    lastError: null,
  };

  public constructor(
    private readonly authService: TeamAuthService,
    private readonly blindIndexKeyStore: ITeamBlindIndexKeyStore,
    private readonly apiClient: TeamApiClient,
    private readonly consentService: TeamConsentService,
    private readonly getTeamState: () => TeamWorkspaceState,
    private readonly gitExecutor?: IGitExecutor,
    options: TeamActivityPublisherOptions = {},
  ) {
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.minPublishIntervalMs = Math.max(
      0,
      options.minPublishIntervalMs ?? DEFAULT_MIN_PUBLISH_INTERVAL_MS,
    );
    this.maxFilesPerSync = Math.min(500, Math.max(1, options.maxFilesPerSync ?? MAX_FILES_PER_ACTIVITY_SYNC));
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.getAllowLocalHttp = options.getAllowLocalHttp ?? (() => false);
    this.presenceStatusProvider = options.presenceStatusProvider ?? (() => 'online');
    this.onStatusChange = options.onStatusChange ?? (() => {});
    this.onAuthOrMembershipError = options.onAuthOrMembershipError;
  }

  public get currentStatus(): TeamSharingStatusSummary {
    return this.statusSummary;
  }

  /**
   * Computes current operational sharing status for the selected workspace without sending network calls.
   */
  public async evaluateStatusSummary(): Promise<TeamSharingStatusSummary> {
    const teamState = this.getTeamState();
    const workspace = teamState.selectedWorkspace;

    if (
      this.isDisposed ||
      !teamState.enabled ||
      teamState.auth.status !== 'connected' ||
      !workspace ||
      !teamState.membership
    ) {
      return this.updateStatusSummary({
        status: 'off',
        workspaceName: workspace?.name ?? null,
        pathPrivacyMode: null,
        publishedFileCount: 0,
        lastError: null,
      });
    }

    const consent = this.consentService.getConsent(workspace.id);
    if (!consent.enabled || consent.consentGrantedAtIso === null) {
      return this.updateStatusSummary({
        status: 'off',
        workspaceName: workspace.name,
        pathPrivacyMode: null,
        publishedFileCount: 0,
        lastError: null,
      });
    }

    const effectiveMode: TeamPathPrivacyMode = workspace.hashFilePaths
      ? 'hmac-blind-index'
      : consent.pathPrivacyMode;

    if (consent.paused || teamState.membership.sharingPaused) {
      return this.updateStatusSummary({
        status: 'paused',
        workspaceName: workspace.name,
        pathPrivacyMode: effectiveMode,
        publishedFileCount: 0,
        lastError: null,
      });
    }

    if (effectiveMode === 'hmac-blind-index') {
      const hmacKey = await this.blindIndexKeyStore.getWorkspacePathKey(workspace.id);
      if (!hmacKey) {
        return this.updateStatusSummary({
          status: 'hmac-unavailable',
          workspaceName: workspace.name,
          pathPrivacyMode: 'hmac-blind-index',
          publishedFileCount: 0,
          lastError:
            'HMAC blind-index key is not provisioned in SecretStorage (E2E key distribution not yet implemented).',
        });
      }
    }

    return this.updateStatusSummary({
      status: 'active',
      workspaceName: workspace.name,
      pathPrivacyMode: effectiveMode,
    });
  }

  /**
   * Accepts the latest local RepositorySnapshot and schedules a debounced publish
   * ONLY if explicit sharing consent is active for the currently selected workspace.
   */
  public onRepositorySnapshot(
    snapshot: RepositorySnapshot | null,
    options: { readonly immediate?: boolean } = {},
  ): void {
    this.latestSnapshot = snapshot;
    if (this.isDisposed) {
      return;
    }

    if (!snapshot || !this.isConsentEligibleSync()) {
      this.clearScheduledTimers();
      void this.evaluateStatusSummary();
      return;
    }

    if (options.immediate || this.debounceMs === 0) {
      this.clearTimer('debounce');
      this.schedulePublishRespectingRateLimit();
      return;
    }

    this.clearTimer('debounce');
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.schedulePublishRespectingRateLimit();
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  /**
   * Synchronously verifies latest eligibility and triggers immediate publish when eligible.
   * If a publish is already in-flight, waits for it to finish (and flushes any newer snapshot).
   */
  public async publishLatestNow(): Promise<boolean> {
    if (this.inFlightPublishPromise) {
      const result = await this.inFlightPublishPromise;
      if (this.pendingResync && !this.isDisposed && this.isConsentEligibleSync()) {
        this.pendingResync = false;
        this.clearScheduledTimers();
        return this.executePublishWithRetry(0);
      }
      return result;
    }

    if (this.isDisposed || !this.latestSnapshot || !this.isConsentEligibleSync()) {
      await this.evaluateStatusSummary();
      return false;
    }

    this.clearScheduledTimers();
    return this.executePublishWithRetry(0);
  }

  /**
   * Immediately cancels pending timers, invalidates in-flight async work, and clears previously
   * published server activity for the target (or active) workspace on a best-effort basis.
   */
  public async stopAndClear(options: {
    readonly workspaceId?: string;
    readonly reason?: string;
    readonly serverUrl?: string;
    readonly allowLocalHttp?: boolean;
  } = {}): Promise<void> {
    this.generation += 1;
    this.clearScheduledTimers();
    this.pendingResync = false;

    const teamState = this.getTeamState();
    const targetWorkspaceId = options.workspaceId ?? teamState.selectedWorkspace?.id ?? this.lastPublishedWorkspaceId;
    const serverUrl = options.serverUrl ?? teamState.serverUrl;

    const hadPublishedForTarget =
      targetWorkspaceId !== null && this.lastPublishedWorkspaceId === targetWorkspaceId;

    this.lastPublishedFingerprint = null;
    if (hadPublishedForTarget) {
      this.lastPublishedWorkspaceId = null;
      this.hasPublishedFilesForCurrentWorkspace = false;
    }

    if (targetWorkspaceId && serverUrl) {
      try {
        const tokenInfo = await this.authService.getValidAccessToken(serverUrl);
        if (tokenInfo) {
        await this.apiClient.clearActivity(
          serverUrl,
          tokenInfo.token,
          options.allowLocalHttp ?? this.getAllowLocalHttp(),
          targetWorkspaceId,
        );
        }
      } catch {
        // Never allow network/server errors during stopAndClear to disrupt Personal Mode or callers.
      }
    }

    if (!this.isDisposed) {
      await this.evaluateStatusSummary();
    } else {
      this.updateStatusSummary({
        status: 'off',
        publishedFileCount: 0,
        lastError: null,
      });
    }
  }

  /**
   * Idempotent shutdown hook for extension deactivation: clears timers synchronously and runs
   * best-effort server cleanup when activity was published.
   */
  public async shutdown(): Promise<void> {
    const activeWorkspaceId =
      this.lastPublishedWorkspaceId ?? this.getTeamState().selectedWorkspace?.id ?? undefined;
    const serverUrl = this.getTeamState().serverUrl;
    this.isDisposed = true;
    this.generation += 1;
    this.clearScheduledTimers();
    this.pendingResync = false;

    if (activeWorkspaceId && serverUrl && this.lastPublishedFingerprint !== null) {
      await this.stopAndClear({
        workspaceId: activeWorkspaceId,
        serverUrl,
        allowLocalHttp: this.getAllowLocalHttp(),
      });
    } else {
      this.lastPublishedFingerprint = null;
      this.lastPublishedWorkspaceId = null;
      this.hasPublishedFilesForCurrentWorkspace = false;
    }
  }

  public dispose(): void {
    if (this.isDisposed) {
      return;
    }
    const hadActivePublication =
      this.lastPublishedWorkspaceId !== null && this.lastPublishedFingerprint !== null;
    const targetWorkspaceId = this.lastPublishedWorkspaceId ?? undefined;
    const serverUrl = this.getTeamState().serverUrl;

    this.isDisposed = true;
    this.generation += 1;
    this.clearScheduledTimers();
    this.pendingResync = false;
    this.lastPublishedFingerprint = null;
    this.lastPublishedWorkspaceId = null;
    this.hasPublishedFilesForCurrentWorkspace = false;

    if (hadActivePublication && targetWorkspaceId && serverUrl) {
      void (async () => {
        try {
        const tokenInfo = await this.authService.getValidAccessToken(serverUrl);
          if (tokenInfo) {
            await this.apiClient.clearActivity(
              serverUrl,
              tokenInfo.token,
              this.getAllowLocalHttp(),
              targetWorkspaceId,
            );
          }
        } catch {
          // Best-effort cleanup during synchronous dispose().
        }
      })();
    }
  }

  private isConsentEligibleSync(): boolean {
    if (this.isDisposed) {
      return false;
    }
    const teamState = this.getTeamState();
    if (
      !teamState.enabled ||
      !teamState.serverUrl ||
      teamState.auth.status !== 'connected' ||
      !teamState.selectedWorkspace ||
      !teamState.membership
    ) {
      return false;
    }
    if (teamState.membership.sharingPaused) {
      return false;
    }
    return this.consentService.canPublishForWorkspace(teamState.selectedWorkspace.id);
  }

  private schedulePublishRespectingRateLimit(): void {
    if (this.isDisposed || !this.latestSnapshot || !this.isConsentEligibleSync()) {
      return;
    }

    if (this.isPublishing) {
      this.pendingResync = true;
      return;
    }

    const elapsedMs = Date.now() - this.lastPublishCompletedAtMs;
    const waitMs = Math.max(0, this.minPublishIntervalMs - elapsedMs);

    if (waitMs === 0) {
      void this.executePublishWithRetry(0);
      return;
    }

    if (this.throttleTimer) {
      return;
    }

    this.throttleTimer = setTimeout(() => {
      this.throttleTimer = undefined;
      void this.executePublishWithRetry(0);
    }, waitMs);
    this.throttleTimer.unref?.();
  }

  private executePublishWithRetry(attempt: number): Promise<boolean> {
    if (this.isDisposed) {
      return Promise.resolve(false);
    }

    if (this.isPublishing && this.inFlightPublishPromise) {
      this.pendingResync = true;
      return this.inFlightPublishPromise;
    }

    this.isPublishing = true;
    const runPromise = this.performPublishWithRetry(attempt).finally(() => {
      this.isPublishing = false;
      if (this.inFlightPublishPromise === runPromise) {
        this.inFlightPublishPromise = null;
      }
      if (this.pendingResync && !this.isDisposed && this.isConsentEligibleSync()) {
        this.pendingResync = false;
        this.schedulePublishRespectingRateLimit();
      }
    });

    this.inFlightPublishPromise = runPromise;
    return runPromise;
  }

  private async performPublishWithRetry(attempt: number): Promise<boolean> {
    if (this.isDisposed) {
      return false;
    }

    const snapshot = this.latestSnapshot;
    const teamState = this.getTeamState();
    const workspace = teamState.selectedWorkspace;
    const membership = teamState.membership;

    if (
      !snapshot ||
      !teamState.enabled ||
      !teamState.serverUrl ||
      teamState.auth.status !== 'connected' ||
      !workspace ||
      !membership ||
      membership.sharingPaused
    ) {
      await this.evaluateStatusSummary();
      return false;
    }

    const workspaceId = workspace.id;
    const serverUrl = teamState.serverUrl;
    const consent = this.consentService.getConsent(workspaceId);
    if (!consent.enabled || consent.paused || consent.consentGrantedAtIso === null) {
      await this.evaluateStatusSummary();
      return false;
    }

    const effectiveMode: TeamPathPrivacyMode = workspace.hashFilePaths
      ? 'hmac-blind-index'
      : consent.pathPrivacyMode;

    const generationAtStart = this.generation;
    const isStillValid = (): boolean => {
      if (this.isDisposed || generationAtStart !== this.generation) {
        return false;
      }
      const current = this.getTeamState();
      if (
        !current.enabled ||
        current.serverUrl !== serverUrl ||
        current.auth.status !== 'connected' ||
        current.selectedWorkspace?.id !== workspaceId ||
        !current.membership ||
        current.membership.sharingPaused
      ) {
        return false;
      }
      return this.consentService.canPublishForWorkspace(workspaceId);
    };

    const allowLocalHttp = this.getAllowLocalHttp();

    let tokenValueForRedaction: string | undefined;
    try {
      const tokenInfo = await this.authService.getValidAccessToken(serverUrl);
      if (!tokenInfo || !isStillValid()) {
        await this.evaluateStatusSummary();
        return false;
      }
      tokenValueForRedaction = tokenInfo.token;
      const outgoingCommitFiles = await this.collectOutgoingCommitCandidates(snapshot);
      if (!isStillValid()) {
        return false;
      }

      const combinedCandidates = [
        ...workingTreeToCandidates(snapshot.workingTree.files),
        ...outgoingCommitFiles,
      ].sort((a, b) => priorityScore(a) - priorityScore(b));

      const transformed = await buildPrivateFileActivityItems({
        workspaceId,
        workspaceRequiresHmac: workspace.hashFilePaths,
        consentPrivacyMode: effectiveMode,
        candidates: combinedCandidates,
        repositoryRoot: snapshot.repositoryRoot,
        maxFiles: this.maxFilesPerSync,
        blindIndexKeyStore: this.blindIndexKeyStore,
      });

      if (!isStillValid()) {
        return false;
      }

      if (!transformed.ok) {
        // Strict privacy rule: never fall back from HMAC mode to plaintext paths.
        // Clear any previously published file activity if needed and surface unavailable status.
        const presencePayload = buildStrictPresencePayload(
          snapshot,
          workspace.defaultTargetBranch,
          this.presenceStatusProvider(),
        );
        if (this.hasPublishedFilesForCurrentWorkspace) {
          await this.apiClient.syncFileActivity(
            serverUrl,
            tokenInfo.token,
            allowLocalHttp,
            workspaceId,
            buildStrictActivityPayload(presencePayload.branchName, []),
          );
          this.hasPublishedFilesForCurrentWorkspace = false;
        }
        this.updateStatusSummary({
          status: 'hmac-unavailable',
          workspaceName: workspace.name,
          pathPrivacyMode: 'hmac-blind-index',
          publishedFileCount: 0,
          lastError: transformed.message,
        });
        return false;
      }

      const presencePayload = buildStrictPresencePayload(
        snapshot,
        workspace.defaultTargetBranch,
        this.presenceStatusProvider(),
      );
      const activityPayload = buildStrictActivityPayload(
        presencePayload.branchName,
        transformed.items,
      );

      const fingerprint = JSON.stringify({
        workspaceId,
        clientInstanceId: tokenInfo.session.clientInstanceId,
        presence: presencePayload,
        activity: activityPayload,
      });

      if (
        this.lastPublishedWorkspaceId === workspaceId &&
        this.lastPublishedFingerprint === fingerprint
      ) {
        this.updateStatusSummary({
          status: 'active',
          workspaceName: workspace.name,
          pathPrivacyMode: effectiveMode,
          publishedFileCount: activityPayload.files.length,
          lastError: null,
        });
        return true;
      }

      if (!isStillValid()) {
        return false;
      }

      await this.apiClient.updatePresence(
        serverUrl,
        tokenInfo.token,
        allowLocalHttp,
        workspaceId,
        presencePayload,
      );

      if (!isStillValid()) {
        return false;
      }

      const shouldSyncFiles =
        activityPayload.files.length > 0 || this.hasPublishedFilesForCurrentWorkspace;
      if (shouldSyncFiles) {
        await this.apiClient.syncFileActivity(
          serverUrl,
          tokenInfo.token,
          allowLocalHttp,
          workspaceId,
          activityPayload,
        );
      }

      if (!isStillValid()) {
        return false;
      }

      this.lastPublishedWorkspaceId = workspaceId;
      this.lastPublishedFingerprint = fingerprint;
      this.hasPublishedFilesForCurrentWorkspace = activityPayload.files.length > 0;
      this.lastPublishCompletedAtMs = Date.now();

      this.updateStatusSummary({
        status: 'active',
        workspaceName: workspace.name,
        pathPrivacyMode: effectiveMode,
        lastPublishedAtIso: new Date().toISOString(),
        publishedFileCount: activityPayload.files.length,
        lastError: null,
      });

      return true;
    } catch (error) {
      if (!isStillValid()) {
        return false;
      }

      if (error instanceof TeamApiError) {
        const safeMsg = redactTeamSecrets(
          error.message,
          tokenValueForRedaction ? [tokenValueForRedaction] : [],
        );
        if (
          error.kind === 'unauthorized' ||
          error.kind === 'forbidden' ||
          error.kind === 'sharing-paused'
        ) {
          this.lastPublishedFingerprint = null;
          this.onAuthOrMembershipError?.(error);
          this.updateStatusSummary({
            status: error.kind === 'sharing-paused' ? 'paused' : 'off',
            workspaceName: workspace.name,
            pathPrivacyMode: effectiveMode,
            publishedFileCount: 0,
            lastError: safeMsg,
          });
          return false;
        }

        const isRetryable =
          error.kind === 'network' ||
          error.kind === 'rate-limited' ||
          (error.kind === 'http-error' && error.statusCode >= 500);

        if (isRetryable && attempt < this.retryDelaysMs.length) {
          const delayMs = this.retryDelaysMs[attempt];
          this.clearTimer('retry');
          this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            if (isStillValid()) {
              void this.executePublishWithRetry(attempt + 1);
            }
          }, delayMs);
          this.retryTimer.unref?.();
        }

        this.updateStatusSummary({
          status: 'active',
          workspaceName: workspace.name,
          pathPrivacyMode: effectiveMode,
          lastError: safeMsg,
        });
        return false;
      }

      this.updateStatusSummary({
        status: 'active',
        workspaceName: workspace.name,
        pathPrivacyMode: effectiveMode,
        lastError: error instanceof Error ? redactTeamSecrets(error.message) : 'Activity sync failed.',
      });
      return false;
    }
  }

  private async collectOutgoingCommitCandidates(
    snapshot: RepositorySnapshot,
  ): Promise<RawActivityCandidate[]> {
    if (
      !this.gitExecutor ||
      snapshot.branchState !== 'branch' ||
      !snapshot.remote.upstreamName ||
      (snapshot.remote.aheadCount ?? 0) <= 0
    ) {
      return [];
    }

    try {
      const result = await this.gitExecutor.run(
        ['diff', '--name-status', '-z', '--no-ext-diff', '@{upstream}...HEAD'],
        snapshot.repositoryRoot,
      );
      if (result.exitCode !== 0 || result.notFound) {
        return [];
      }
      return parseGitDiffNameStatusZ(result.stdout);
    } catch {
      return [];
    }
  }

  private clearTimer(which: 'debounce' | 'throttle' | 'retry'): void {
    if (which === 'debounce' && this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    } else if (which === 'throttle' && this.throttleTimer) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = undefined;
    } else if (which === 'retry' && this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  private clearScheduledTimers(): void {
    this.clearTimer('debounce');
    this.clearTimer('throttle');
    this.clearTimer('retry');
  }

  private updateStatusSummary(partial: Partial<TeamSharingStatusSummary>): TeamSharingStatusSummary {
    const nextStatus: TeamSharingOperationalStatus = partial.status ?? this.statusSummary.status;
    const candidate: TeamSharingStatusSummary = {
      ...this.statusSummary,
      ...partial,
      status: nextStatus,
    };

    const changed =
      candidate.status !== this.statusSummary.status ||
      candidate.workspaceName !== this.statusSummary.workspaceName ||
      candidate.pathPrivacyMode !== this.statusSummary.pathPrivacyMode ||
      candidate.lastPublishedAtIso !== this.statusSummary.lastPublishedAtIso ||
      candidate.publishedFileCount !== this.statusSummary.publishedFileCount ||
      candidate.lastError !== this.statusSummary.lastError;

    this.statusSummary = candidate;
    if (changed) {
      this.onStatusChange(this.statusSummary);
    }
    return this.statusSummary;
  }
}
