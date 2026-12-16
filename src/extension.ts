import { createHash } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { GitExecutorHolder, createExtensionServices } from './extensionWiring';
import { DetectOptions, FetchMode, GitRepositoryDetector } from './git/gitRepositoryDetector';
import { GitHubApiClient } from './github/githubApiClient';
import { GitHubAuthService } from './github/githubAuthService';
import { GitHubCommitService } from './github/githubCommitService';
import { GitHubCoordinator } from './github/githubCoordinator';
import { GitHubRepositoryService } from './github/githubRepositoryService';
import { PullRequestService } from './github/pullRequestService';
import { PushReminderService } from './monitoring/pushReminderService';
import { RefreshController, RefreshTrigger } from './monitoring/refreshController';
import { TeamActivityPublisher } from './team/teamActivityPublisher';
import { TeamApiClient, redactTeamSecrets, validateTeamServerUrl } from './team/teamApiClient';
import { TeamAuthService } from './team/teamAuthService';
import { TeamConsentService } from './team/teamConsentService';
import { buildTeamDashboardViewModel } from './team/teamDashboardModel';
import { TeamRuntimeSettings, TeamWorkspaceManager } from './team/teamWorkspaceManager';
import {
  DashboardViewModel,
  PushReminder,
  ReminderSettings,
  RepositorySnapshot,
  WorkspaceGitState,
} from './types/git';
import { GitHubDashboardData } from './types/github';
import {
  TeamDashboardViewModel,
  TeamPathPrivacyMode,
  TeamSharingStatusSummary,
  TeamWorkspaceState,
} from './types/team';
import { GitGuardSidebarProvider } from './ui/sidebarProvider';
import { StatusBarController } from './ui/statusBarController';

const REFRESH_DEBOUNCE_MS = 400;
let activeExtensionShutdown: (() => Promise<void>) | undefined;

interface GitGuardRuntimeConfig {
  readonly reminders: ReminderSettings;
  readonly autoFetchOnRefresh: boolean;
  readonly fetchIntervalMs: number;
  readonly githubOAuthClientId: string;
  readonly githubAutoRefreshIntervalMs: number;
  readonly githubCommitHistoryLimit: number;
  readonly team: TeamRuntimeSettings;
}

function readGitGuardConfig(): GitGuardRuntimeConfig {
  const config = vscode.workspace.getConfiguration('gitguard');
  return {
    reminders: {
      enabled: config.get<boolean>('reminders.enabled', true),
      frequencyMinutes: Math.max(1, config.get<number>('reminders.frequencyMinutes', 30)),
      pendingChangesThresholdMinutes: Math.max(
        1,
        config.get<number>('reminders.pendingChangesThresholdMinutes', 30),
      ),
      unpushedCommitThreshold: Math.max(1, config.get<number>('reminders.unpushedCommitThreshold', 1)),
    },
    autoFetchOnRefresh: config.get<boolean>('fetch.autoFetchOnRefresh', true),
    fetchIntervalMs: Math.max(1, config.get<number>('fetch.intervalMinutes', 5)) * 60_000,
    githubOAuthClientId: config.get<string>('github.oauthClientId', '').trim(),
    githubAutoRefreshIntervalMs:
      Math.max(1, config.get<number>('github.autoRefreshIntervalMinutes', 5)) * 60_000,
    githubCommitHistoryLimit: Math.min(
      50,
      Math.max(1, config.get<number>('github.commitHistoryLimit', 10)),
    ),
    team: {
      enabled: config.get<boolean>('team.enabled', false),
      serverUrl: config.get<string>('team.serverUrl', '').trim().replace(/\/+$/, ''),
      allowLocalHttp: config.get<boolean>('team.allowLocalHttp', false),
      pollingIntervalSeconds: Math.min(
        300,
        Math.max(10, config.get<number>('team.pollingIntervalSeconds', 30)),
      ),
    },
  };
}

function isInsideGitDirectory(fsPath: string): boolean {
  return fsPath.split(path.sep).includes('.git');
}

function resolveWorkspaceFolderPathForUri(uri: vscode.Uri | undefined): string | undefined {
  if (!uri || uri.scheme !== 'file') {
    return undefined;
  }
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  return folder?.uri.scheme === 'file' ? folder.uri.fsPath : undefined;
}

function resolveTargetWorkspacePath(): string | undefined {
  const activeFolder = resolveWorkspaceFolderPathForUri(
    vscode.window.activeTextEditor?.document.uri,
  );
  if (activeFolder) {
    return activeFolder;
  }

  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return undefined;
  }

  const fileFolder = folders.find((folder) => folder.uri.scheme === 'file');
  return fileFolder?.uri.fsPath;
}

function resolveFetchMode(trigger: RefreshTrigger, config: GitGuardRuntimeConfig): FetchMode {
  if (trigger === 'fetch') {
    return 'force';
  }
  if (
    (trigger === 'manual' || trigger === 'startup' || trigger === 'workspace') &&
    config.autoFetchOnRefresh
  ) {
    return 'if-due';
  }
  return 'none';
}

function isAllowedGitHubExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return parsed.protocol === 'https:' && (host === 'github.com' || host.endsWith('.github.com'));
  } catch {
    return false;
  }
}

function resolveRepoCanonicalId(
  githubData: GitHubDashboardData,
  localRepo: RepositorySnapshot | null,
): string | null {
  if (githubData.remoteDetection.status === 'detected') {
    const { owner, repo } = githubData.remoteDetection.primary;
    return `github.com/${owner}/${repo}`;
  }
  if (localRepo) {
    const digest = createHash('sha256')
      .update(`${localRepo.repositoryName}:${localRepo.remote.remoteName ?? 'local'}`)
      .digest('hex');
    return `repo:${digest}`;
  }
  return null;
}

function formatTeamError(error: unknown): string {
  const raw = error instanceof Error ? error.message : 'Unexpected team operation error.';
  return redactTeamSecrets(raw);
}

async function emitReminderPopup(reminder: PushReminder): Promise<void> {
  const title = `GuitGuardX: ${reminder.title} — ${reminder.message}`;
  const actionOpen = 'Open GuitGuardX';
  const actionSettings = 'Configure Reminders';

  const selection =
    reminder.severity === 'alert' || reminder.severity === 'warning'
      ? await vscode.window.showWarningMessage(title, actionOpen, actionSettings)
      : await vscode.window.showInformationMessage(title, actionOpen, actionSettings);

  if (selection === actionOpen) {
    await vscode.commands.executeCommand('gitguard.dashboard.focus');
  } else if (selection === actionSettings) {
    await vscode.commands.executeCommand('workbench.action.openSettings', 'gitguard.reminders');
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const gitExecutor = GitExecutorHolder.defaultExecutor();
  const detector = new GitRepositoryDetector(gitExecutor);
  const reminderService = new PushReminderService();
  const statusBar = new StatusBarController();

  const apiClient = new GitHubApiClient();
  const authService = new GitHubAuthService(context.secrets, apiClient);
  const repoService = new GitHubRepositoryService(apiClient, gitExecutor);
  const pullRequestService = new PullRequestService(apiClient);
  const commitService = new GitHubCommitService(apiClient);

  const teamAuthService = new TeamAuthService(context.secrets);
  const teamApiClient = new TeamApiClient();
  const teamConsentService = new TeamConsentService(context.globalState);

  const { pushModelUpdate } = createExtensionServices();
  let latestSequence = 0;
  let latestLocalState: WorkspaceGitState = {
    kind: 'no-workspace',
    message: 'Inspecting workspace...',
  };
  let latestReminders: readonly PushReminder[] = [];
  let latestTeamSharingStatus: TeamSharingStatusSummary = {
    status: 'off',
    workspaceName: null,
    pathPrivacyMode: null,
    lastPublishedAtIso: null,
    publishedFileCount: 0,
    lastError: null,
  };
  let latestTeamDashboard: TeamDashboardViewModel | undefined;
  let teamUiSequence = 0;

  const getCurrentRepository = (): RepositorySnapshot | null =>
    latestLocalState.kind === 'ready' ? latestLocalState.repository : null;

  const buildCurrentViewModel = (githubData: GitHubDashboardData): DashboardViewModel => {
    const config = readGitGuardConfig();
    return {
      state: latestLocalState,
      reminders: latestReminders,
      remindersEnabled: config.reminders.enabled,
      github: githubData,
      teamSharing: latestTeamSharingStatus,
      teamDashboard: latestTeamDashboard,
    };
  };

  const renderAll = (githubData: GitHubDashboardData): void => {
    pushModelUpdate(statusBar, sidebarProvider, buildCurrentViewModel(githubData));
  };

  const githubCoordinator = new GitHubCoordinator(
    apiClient,
    authService,
    repoService,
    pullRequestService,
    commitService,
    (githubData) => {
      renderAll(githubData);
    },
  );

  let teamActivityPublisher: TeamActivityPublisher;

  const teamManager = new TeamWorkspaceManager(
    teamAuthService,
    teamApiClient,
    context.workspaceState,
    readGitGuardConfig().team,
    () => {
      teamActivityPublisher?.onRepositorySnapshot(getCurrentRepository());
    },
  );

  const syncTeamDashboardToSidebar = async (teamState: TeamWorkspaceState): Promise<void> => {
    const seq = ++teamUiSequence;
    const workspaceId = teamState.selectedWorkspace?.id;
    const consent = workspaceId ? teamConsentService.getConsent(workspaceId) : null;
    const hmacKeyAvailable = workspaceId
      ? Boolean(await teamAuthService.getWorkspacePathKey(workspaceId))
      : false;
    if (seq !== teamUiSequence) {
      return;
    }

    latestTeamDashboard = buildTeamDashboardViewModel({
      teamState,
      consent,
      sharingSummary: latestTeamSharingStatus,
      hmacKeyAvailable,
    });
    sidebarProvider.updateTeamDashboard(latestTeamDashboard);
  };

  teamActivityPublisher = new TeamActivityPublisher(
    teamAuthService,
    teamAuthService,
    teamApiClient,
    teamConsentService,
    () => teamManager.currentState,
    gitExecutor,
    {
      getAllowLocalHttp: () => teamManager.currentSettings.allowLocalHttp,
      onStatusChange: (summary) => {
        latestTeamSharingStatus = summary;
        statusBar.update(buildCurrentViewModel(githubCoordinator.data));
        void syncTeamDashboardToSidebar(teamManager.currentState);
      },
      onAuthOrMembershipError: () => {
        void teamManager.listWorkspaces().catch(() => {});
      },
    },
  );

  latestTeamDashboard = buildTeamDashboardViewModel({
    teamState: teamManager.currentState,
    consent: null,
    sharingSummary: latestTeamSharingStatus,
    hmacKeyAvailable: false,
  });

  const teamStateSubscription = teamManager.onDidChangeState((teamState) => {
    void syncTeamDashboardToSidebar(teamState);
  });

  teamManager.setLifecycleHooks({
    onBeforeWorkspaceDeactivate: async (workspaceId, reason) => {
      await teamActivityPublisher.stopAndClear({
        workspaceId,
        reason,
        serverUrl: teamManager.currentSettings.serverUrl,
        allowLocalHttp: teamManager.currentSettings.allowLocalHttp,
      });
    },
  });

  activeExtensionShutdown = async () => {
    await teamActivityPublisher.shutdown();
    teamManager.dispose();
  };

  const ensureTeamServerUrl = async (): Promise<string | null> => {
    const config = readGitGuardConfig();
    if (config.team.serverUrl) {
      try {
        validateTeamServerUrl(config.team.serverUrl, config.team.allowLocalHttp);
        return config.team.serverUrl;
      } catch (error) {
        void vscode.window.showErrorMessage(`GuitGuardX: ${formatTeamError(error)}`);
        return null;
      }
    }

    const entered = await vscode.window.showInputBox({
      prompt: 'Enter your GuitGuardX Team Collaboration server URL (HTTPS in production)',
      placeHolder: 'https://team.example.com or http://127.0.0.1:8787',
      ignoreFocusOut: true,
    });
    if (!entered || !entered.trim()) {
      return null;
    }

    const trimmed = entered.trim().replace(/\/+$/, '');
    try {
      validateTeamServerUrl(trimmed, config.team.allowLocalHttp);
    } catch (error) {
      void vscode.window.showErrorMessage(`GuitGuardX: ${formatTeamError(error)}`);
      return null;
    }

    await vscode.workspace
      .getConfiguration('gitguard')
      .update('team.serverUrl', trimmed, vscode.ConfigurationTarget.Global);
    return trimmed;
  };

  const handleConnectGitHub = async (): Promise<void> => {
    const config = readGitGuardConfig();
    const hasOAuthClientId = config.githubOAuthClientId.length > 0;

    const deviceOption = hasOAuthClientId
      ? 'OAuth Device Flow (Browser)'
      : 'OAuth Device Flow (Configure Client ID)';
    const patOption = 'Personal Access Token (SecretStorage)';

    const choice = await vscode.window.showQuickPick([deviceOption, patOption], {
      placeHolder: 'Choose a secure GitHub authentication method for GuitGuardX',
    });

    if (!choice) {
      return;
    }

    if (choice === deviceOption) {
      if (!hasOAuthClientId) {
        const openSetting = 'Open OAuth Client ID Setting';
        const usePat = 'Use Personal Access Token Instead';
        const picked = await vscode.window.showInformationMessage(
          'Set gitguard.github.oauthClientId to your GitHub OAuth App Client ID (no client secret needed) to use Device Flow.',
          openSetting,
          usePat,
        );
        if (picked === openSetting) {
          await vscode.commands.executeCommand(
            'workbench.action.openSettings',
            'gitguard.github.oauthClientId',
          );
          return;
        }
        if (picked !== usePat) {
          return;
        }
      } else {
        const abortController = new AbortController();
        githubCoordinator.setAuthState({
          status: 'connecting',
          message: 'Starting GitHub Device Flow authorization...',
        });

        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: 'GuitGuardX: Connecting to GitHub',
            cancellable: true,
          },
          async (progress, token) => {
            token.onCancellationRequested(() => abortController.abort());
            const authResult = await authService.connectWithDeviceFlow(
              config.githubOAuthClientId,
              {
                signal: abortController.signal,
                onUserCode: async (info) => {
                  await vscode.env.clipboard.writeText(info.userCode);
                  progress.report({
                    message: `Enter code ${info.userCode} (copied) at github.com/login/device`,
                  });
                  githubCoordinator.setAuthState({
                    status: 'connecting',
                    message: `Waiting for approval in browser. Code: ${info.userCode}`,
                  });
                  const openBtn = 'Open GitHub Device Page';
                  void vscode.window
                    .showInformationMessage(
                      `GuitGuardX GitHub code ${info.userCode} copied to clipboard.`,
                      openBtn,
                    )
                    .then((selected) => {
                      if (selected === openBtn && isAllowedGitHubExternalUrl(info.verificationUri)) {
                        void vscode.env.openExternal(vscode.Uri.parse(info.verificationUri));
                      }
                    });
                },
              },
            );

            githubCoordinator.setAuthState(authResult);
            if (authResult.status === 'connected') {
              void vscode.window.showInformationMessage(
                `GuitGuardX connected to GitHub as @${authResult.username}.`,
              );
              await githubCoordinator.sync(getCurrentRepository(), {
                force: true,
                autoRefreshIntervalMs: config.githubAutoRefreshIntervalMs,
                commitHistoryLimit: config.githubCommitHistoryLimit,
              });
            } else if (authResult.status === 'invalid') {
              void vscode.window.showErrorMessage(`GuitGuardX: ${authResult.message}`);
            }
          },
        );
        return;
      }
    }

    const tokenInput = await vscode.window.showInputBox({
      prompt:
        'Enter a least-privilege GitHub Personal Access Token (recommended scopes: repo or public_repo + read:user). Stored securely in SecretStorage.',
      password: true,
      ignoreFocusOut: true,
      placeHolder: 'github_pat_... or ghp_...',
    });

    if (!tokenInput) {
      return;
    }

    githubCoordinator.setAuthState({
      status: 'connecting',
      message: 'Validating GitHub credentials...',
    });

    const result = await authService.connectWithToken(tokenInput, 'personal-access-token');
    githubCoordinator.setAuthState(result);

    if (result.status === 'connected') {
      void vscode.window.showInformationMessage(
        `GuitGuardX connected to GitHub as @${result.username}.`,
      );
      await githubCoordinator.sync(getCurrentRepository(), {
        force: true,
        autoRefreshIntervalMs: config.githubAutoRefreshIntervalMs,
        commitHistoryLimit: config.githubCommitHistoryLimit,
      });
    } else if (result.status === 'invalid') {
      void vscode.window.showErrorMessage(`GuitGuardX: ${result.message}`);
    }
  };

  const handleDisconnectGitHub = async (): Promise<void> => {
    const result = await authService.disconnect();
    githubCoordinator.setAuthState(result);
    void vscode.window.showInformationMessage('GuitGuardX disconnected from GitHub.');
  };

  const handleCheckGitHub = async (): Promise<void> => {
    const state = await githubCoordinator.checkAuth();
    if (state.status === 'connected') {
      void vscode.window.showInformationMessage(
        `GuitGuardX: Connected to GitHub as @${state.username}.`,
      );
    } else if (state.status === 'disconnected') {
      void vscode.window.showInformationMessage('GuitGuardX: Not connected to GitHub.');
    } else if (state.status === 'invalid') {
      void vscode.window.showWarningMessage(`GuitGuardX: ${state.message}`);
    }
  };

  const handleConnectTeamAccount = async (): Promise<void> => {
    const serverUrl = await ensureTeamServerUrl();
    if (!serverUrl) {
      return;
    }

    const githubToken = await authService.getStoredToken();
    if (!githubToken) {
      const connectGh = 'Connect GitHub First';
      const choice = await vscode.window.showInformationMessage(
        'GuitGuardX Team Mode uses your GitHub identity to authenticate. Connect GitHub first.',
        connectGh,
      );
      if (choice === connectGh) {
        await handleConnectGitHub();
      }
      return;
    }

    try {
      const config = readGitGuardConfig();
      const teamState = await teamManager.connectAccount(
        serverUrl,
        githubToken,
        config.team.allowLocalHttp,
      );
      if (teamState.auth.status === 'connected') {
        void vscode.window.showInformationMessage(
          `GuitGuardX Team account connected as @${teamState.auth.developer.username}.`,
        );
      }
    } catch (error) {
      void vscode.window.showErrorMessage(`GuitGuardX Team: ${formatTeamError(error)}`);
    }
  };

  const handleCreateTeamWorkspace = async (): Promise<void> => {
    const localRepo = getCurrentRepository();
    const canonicalId = resolveRepoCanonicalId(githubCoordinator.data, localRepo);
    if (!canonicalId) {
      void vscode.window.showWarningMessage(
        'Open a Git repository before creating a GuitGuardX team workspace.',
      );
      return;
    }

    const workspaceName = await vscode.window.showInputBox({
      prompt: 'Enter a name for the new team workspace',
      value: localRepo?.repositoryName ?? '',
      validateInput: (val) =>
        val.trim().length < 2 || val.trim().length > 80
          ? 'Workspace name must be between 2 and 80 characters.'
          : null,
      ignoreFocusOut: true,
    });
    if (!workspaceName) {
      return;
    }

    const targetBranch = await vscode.window.showInputBox({
      prompt: 'Default integration/target branch for this workspace',
      value: 'main',
      validateInput: (val) =>
        !val.trim() || val.includes('..') || /\s/.test(val.trim())
          ? 'Enter a valid branch name without spaces or "..".'
          : null,
      ignoreFocusOut: true,
    });
    if (!targetBranch) {
      return;
    }

    const privacyPick = await vscode.window.showQuickPick(
      [
        'Standard (share repo-relative file paths)',
        'Strict Privacy (HMAC blind-index file paths)',
      ],
      {
        placeHolder: 'Choose file-path privacy mode for this team workspace',
      },
    );
    if (!privacyPick) {
      return;
    }

    try {
      const bundle = await teamManager.createWorkspace({
        name: workspaceName.trim(),
        repoCanonicalId: canonicalId,
        defaultTargetBranch: targetBranch.trim(),
        hashFilePaths: privacyPick.startsWith('Strict Privacy'),
      });
      void vscode.window.showInformationMessage(
        `Created team workspace "${bundle.workspace.name}" (${bundle.membership.role}).`,
      );
    } catch (error) {
      void vscode.window.showErrorMessage(`GuitGuardX Team: ${formatTeamError(error)}`);
    }
  };

  const handleJoinTeamWorkspace = async (): Promise<void> => {
    const inviteCode = await vscode.window.showInputBox({
      prompt: 'Enter the workspace invite code provided by a team admin',
      password: true,
      ignoreFocusOut: true,
      validateInput: (val) =>
        val.trim().length < 12 ? 'Invite code appears too short.' : null,
    });
    if (!inviteCode) {
      return;
    }

    const canonicalId = resolveRepoCanonicalId(githubCoordinator.data, getCurrentRepository());
    try {
      const bundle = await teamManager.joinWorkspace({
        inviteCode: inviteCode.trim(),
        expectedRepoCanonicalId: canonicalId ?? undefined,
      });
      void vscode.window.showInformationMessage(
        `Joined team workspace "${bundle.workspace.name}" as ${bundle.membership.role}.`,
      );
    } catch (error) {
      void vscode.window.showErrorMessage(`GuitGuardX Team: ${formatTeamError(error)}`);
    }
  };

  const handleListTeamWorkspaces = async (): Promise<void> => {
    try {
      const bundles = await teamManager.listWorkspaces();
      if (bundles.length === 0) {
        void vscode.window.showInformationMessage(
          'No team workspaces found for your account yet. Create or join one first.',
        );
        return;
      }
      const picked = await vscode.window.showQuickPick(
        bundles.map((b) => ({
          label: b.workspace.name,
          description: `${b.membership.role} · ${b.membership.sharingPaused ? 'Paused' : 'Active'}`,
          detail: b.workspace.repoCanonicalId,
          workspaceId: b.workspace.id,
        })),
        { placeHolder: 'Your GuitGuardX Team Workspaces (select to switch)' },
      );
      if (picked) {
        await teamManager.switchWorkspace(picked.workspaceId);
        void vscode.window.showInformationMessage(
          `Switched active team workspace to "${picked.label}".`,
        );
      }
    } catch (error) {
      void vscode.window.showErrorMessage(`GuitGuardX Team: ${formatTeamError(error)}`);
    }
  };

  const handleSwitchTeamWorkspace = async (): Promise<void> => {
    await handleListTeamWorkspaces();
  };

  const handleCreateInvite = async (): Promise<void> => {
    const maxUsesRaw = await vscode.window.showInputBox({
      prompt: 'Maximum uses for this invite code (1 for single-use)',
      value: '1',
      validateInput: (val) => {
        const num = Number(val.trim());
        return Number.isInteger(num) && num >= 1 && num <= 100
          ? null
          : 'Enter an integer between 1 and 100.';
      },
    });
    if (!maxUsesRaw) {
      return;
    }

    try {
      const created = await teamManager.createInvite({
        expiresInMinutes: 1440,
        maxUses: Number.parseInt(maxUsesRaw.trim(), 10),
      });
      await vscode.env.clipboard.writeText(created.inviteCode);
      void vscode.window.showInformationMessage(
        `Workspace invite code copied to clipboard (max uses: ${created.invite.maxUses}, expires: ${new Date(created.invite.expiresAtIso).toLocaleString()}).`,
      );
    } catch (error) {
      void vscode.window.showErrorMessage(`GuitGuardX Team: ${formatTeamError(error)}`);
    }
  };

  const handleDisconnectTeamAccount = async (): Promise<void> => {
    const confirm = await vscode.window.showWarningMessage(
      'Disconnect your GuitGuardX team account and clear the stored team session?',
      { modal: true },
      'Disconnect',
    );
    if (confirm !== 'Disconnect') {
      return;
    }
    await teamManager.disconnectAccount();
    void vscode.window.showInformationMessage('GuitGuardX team account disconnected.');
  };

  const handleEnableTeamSharing = async (): Promise<void> => {
    const state = teamManager.currentState;
    if (!state.enabled) {
      const openSettings = 'Open Team Settings';
      const picked = await vscode.window.showWarningMessage(
        'Enable gitguard.team.enabled in Settings before enabling Team Activity Sharing.',
        openSettings,
      );
      if (picked === openSettings) {
        await vscode.commands.executeCommand('workbench.action.openSettings', 'gitguard.team');
      }
      return;
    }

    const workspace = state.selectedWorkspace;
    const membership = state.membership;
    if (!workspace || !membership || state.auth.status !== 'connected') {
      void vscode.window.showWarningMessage(
        'Connect your team account and select a team workspace before enabling sharing.',
      );
      return;
    }

    if (workspace.hashFilePaths) {
      const existingKey = await teamAuthService.getWorkspacePathKey(workspace.id);
      if (!existingKey) {
        void vscode.window.showWarningMessage(
          `Team workspace "${workspace.name}" enforces Strict Privacy (HMAC blind-index file paths), which is currently unavailable because automatic E2E workspace key distribution is not yet implemented and no out-of-band HMAC key is stored in SecretStorage. Sharing remains disabled and GuitGuardX will not fall back to plaintext paths.`,
          { modal: true },
        );
        await teamActivityPublisher.evaluateStatusSummary();
        return;
      }
    }

    let selectedMode: TeamPathPrivacyMode = workspace.hashFilePaths
      ? 'hmac-blind-index'
      : 'relative-path';

    if (!workspace.hashFilePaths) {
      const policyPick = await vscode.window.showQuickPick(
        [
          {
            label: 'Standard Privacy — Explicitly approved relative file paths',
            description: 'Shares repo-relative POSIX file paths with team workspace members',
            mode: 'relative-path' as const,
          },
          {
            label: 'Strict Privacy — HMAC blind-index file identifiers (Unavailable)',
            description: 'Requires out-of-band E2E workspace key distribution (not yet implemented)',
            mode: 'hmac-blind-index' as const,
          },
        ],
        {
          placeHolder: `Select path privacy policy for "${workspace.name}" (never transmits source code or diffs)`,
        },
      );
      if (!policyPick) {
        return;
      }
      if (policyPick.mode === 'hmac-blind-index') {
        const provisionedKey = await teamAuthService.getWorkspacePathKey(workspace.id);
        if (!provisionedKey) {
          void vscode.window.showWarningMessage(
            'HMAC blind-index publishing is unavailable until shared E2E workspace key distribution is implemented or an out-of-band key is provisioned in SecretStorage. Sharing remains disabled without falling back to plaintext paths.',
            { modal: true },
          );
          return;
        }
      }
      selectedMode = policyPick.mode;
    }

    const disclosure = TeamConsentService.describeSharedMetadata(selectedMode);
    const confirm = await vscode.window.showInformationMessage(
      `Enable Team Activity Sharing for "${workspace.name}"?\n\nShared metadata:\n• ${disclosure.sharedFields.join('\n• ')}\n\nNever shared:\n• ${disclosure.neverSharedFields.join('\n• ')}`,
      { modal: true },
      'Enable Sharing',
    );
    if (confirm !== 'Enable Sharing') {
      return;
    }

    await teamConsentService.grantConsent(workspace.id, selectedMode);
    if (membership.sharingPaused) {
      await teamManager.setSharingPaused(false);
    }

    teamActivityPublisher.onRepositorySnapshot(getCurrentRepository(), { immediate: true });
    void syncTeamDashboardToSidebar(teamManager.currentState);
    void vscode.window.showInformationMessage(
      `Team activity sharing enabled for "${workspace.name}" (${disclosure.pathModeDescription}).`,
    );
  };

  const handleDisableTeamSharing = async (): Promise<void> => {
    const workspace = teamManager.currentState.selectedWorkspace;
    if (!workspace) {
      void vscode.window.showWarningMessage('No active team workspace selected.');
      return;
    }

    await teamConsentService.revokeConsent(workspace.id);
    await teamActivityPublisher.stopAndClear({
      workspaceId: workspace.id,
      reason: 'disabled',
      serverUrl: teamManager.currentSettings.serverUrl,
      allowLocalHttp: teamManager.currentSettings.allowLocalHttp,
    });
    void syncTeamDashboardToSidebar(teamManager.currentState);
    void vscode.window.showInformationMessage(
      `Team activity sharing disabled for "${workspace.name}". Any previously published activity has been cleared.`,
    );
  };

  const handlePauseTeamSharing = async (): Promise<void> => {
    const workspace = teamManager.currentState.selectedWorkspace;
    if (!workspace) {
      void vscode.window.showWarningMessage('No active team workspace selected.');
      return;
    }
    const confirm = await vscode.window.showWarningMessage(
      `Pause team sharing in "${workspace.name}"? Any shared presence or file activity on the server will be cleared.`,
      { modal: true },
      'Pause Sharing',
    );
    if (confirm !== 'Pause Sharing') {
      return;
    }
    try {
      await teamConsentService.setPaused(workspace.id, true);
      await teamManager.setSharingPaused(true);
      void vscode.window.showInformationMessage(`Team sharing paused for "${workspace.name}".`);
    } catch (error) {
      void vscode.window.showErrorMessage(`GuitGuardX Team: ${formatTeamError(error)}`);
    }
  };

  const handleResumeTeamSharing = async (): Promise<void> => {
    const workspace = teamManager.currentState.selectedWorkspace;
    if (!workspace) {
      void vscode.window.showWarningMessage('No active team workspace selected.');
      return;
    }
    try {
      await teamConsentService.setPaused(workspace.id, false);
      await teamManager.setSharingPaused(false);

      if (!teamConsentService.hasExplicitConsent(workspace.id)) {
        const enableNow = 'Enable Activity Sharing';
        const picked = await vscode.window.showInformationMessage(
          `Workspace pause lifted for "${workspace.name}", but activity publishing requires explicit per-workspace consent.`,
          enableNow,
        );
        if (picked === enableNow) {
          await handleEnableTeamSharing();
        }
        return;
      }

      teamActivityPublisher.onRepositorySnapshot(getCurrentRepository(), { immediate: true });
      void vscode.window.showInformationMessage(`Team sharing resumed for "${workspace.name}".`);
    } catch (error) {
      void vscode.window.showErrorMessage(`GuitGuardX Team: ${formatTeamError(error)}`);
    }
  };

  const handleLeaveTeamWorkspace = async (): Promise<void> => {
    const workspace = teamManager.currentState.selectedWorkspace;
    if (!workspace) {
      void vscode.window.showWarningMessage('No active team workspace selected.');
      return;
    }
    const confirm = await vscode.window.showWarningMessage(
      `Leave team workspace "${workspace.name}"? This deletes your membership and clears your shared activity.`,
      { modal: true },
      'Leave Workspace',
    );
    if (confirm !== 'Leave Workspace') {
      return;
    }
    try {
      await teamManager.leaveSelectedWorkspace();
      await teamConsentService.deleteConsent(workspace.id);
      await teamActivityPublisher.evaluateStatusSummary();
      void vscode.window.showInformationMessage(`Left team workspace "${workspace.name}".`);
    } catch (error) {
      void vscode.window.showErrorMessage(`GuitGuardX Team: ${formatTeamError(error)}`);
    }
  };

  const sidebarProvider = new GitGuardSidebarProvider(context.extensionUri, {
    onRefreshRequested: async () => refreshController.runNow('manual'),
    onFetchRequested: async () => refreshController.runNow('fetch'),
    onOpenSettingsRequested: async () => {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'gitguard');
    },
    onConnectGitHubRequested: handleConnectGitHub,
    onDisconnectGitHubRequested: handleDisconnectGitHub,
    onCheckGitHubRequested: handleCheckGitHub,
    onRefreshGitHubRequested: async () => {
      const config = readGitGuardConfig();
      await githubCoordinator.sync(getCurrentRepository(), {
        force: true,
        autoRefreshIntervalMs: config.githubAutoRefreshIntervalMs,
        commitHistoryLimit: config.githubCommitHistoryLimit,
      });
    },
    onLoadCommitPageRequested: async (page: number) => {
      const config = readGitGuardConfig();
      await githubCoordinator.sync(getCurrentRepository(), {
        force: true,
        commitPage: page,
        autoRefreshIntervalMs: config.githubAutoRefreshIntervalMs,
        commitHistoryLimit: config.githubCommitHistoryLimit,
      });
    },
    onOpenExternalUrlRequested: async (url: string) => {
      if (isAllowedGitHubExternalUrl(url)) {
        await vscode.env.openExternal(vscode.Uri.parse(url));
      } else {
        void vscode.window.showWarningMessage('Blocked opening a non-GitHub or insecure URL.');
      }
    },
    onTeamActionRequested: async (action: string) => {
      switch (action) {
        case 'teamConnectAccount':
          await handleConnectTeamAccount();
          break;
        case 'teamCreateWorkspace':
          await handleCreateTeamWorkspace();
          break;
        case 'teamJoinWorkspace':
          await handleJoinTeamWorkspace();
          break;
        case 'teamSwitchWorkspace':
          await handleSwitchTeamWorkspace();
          break;
        case 'teamEnableSharing':
          await handleEnableTeamSharing();
          break;
        case 'teamPauseSharing':
          await handlePauseTeamSharing();
          break;
        case 'teamResumeSharing':
          await handleResumeTeamSharing();
          break;
        case 'teamDisableSharing':
          await handleDisableTeamSharing();
          break;
        case 'teamLeaveWorkspace':
          await handleLeaveTeamWorkspace();
          break;
        case 'teamDisconnectAccount':
          await handleDisconnectTeamAccount();
          break;
        case 'teamOpenSettings':
          await vscode.commands.executeCommand('workbench.action.openSettings', 'gitguard.team');
          break;
      }
    },
  });

  const refreshController = new RefreshController(async ({ trigger, sequence }) => {
    latestSequence = sequence;
    const config = readGitGuardConfig();
    const targetPath = resolveTargetWorkspacePath();
    refreshController.setActiveWorkspacePath(targetPath);

    const detectOptions: DetectOptions = {
      fetchMode: resolveFetchMode(trigger, config),
      fetchIntervalMs: config.fetchIntervalMs,
    };

    const state = await detector.detect(targetPath, detectOptions);
    if (sequence !== latestSequence) {
      return;
    }

    latestLocalState = state;
    latestReminders =
      state.kind === 'ready'
        ? reminderService.evaluate(state.repository, config.reminders)
        : [];

    renderAll(githubCoordinator.data);
    teamActivityPublisher.onRepositorySnapshot(getCurrentRepository());

    const notification = reminderService.selectNotificationToEmit(latestReminders, config.reminders);
    if (notification) {
      void emitReminderPopup(notification);
    }

    if (
      trigger === 'startup' ||
      trigger === 'manual' ||
      trigger === 'fetch' ||
      trigger === 'workspace' ||
      trigger === 'editor' ||
      trigger === 'git-meta' ||
      trigger === 'config'
    ) {
      void githubCoordinator.sync(getCurrentRepository(), {
        force: trigger === 'manual' || trigger === 'fetch',
        autoRefreshIntervalMs: config.githubAutoRefreshIntervalMs,
        commitHistoryLimit: config.githubCommitHistoryLimit,
      });
    }
  }, REFRESH_DEBOUNCE_MS);

  const gitMetaWatcher = vscode.workspace.createFileSystemWatcher('**/.git/{HEAD,index,refs/**}');

  context.subscriptions.push(
    statusBar,
    { dispose: () => refreshController.dispose() },
    { dispose: () => teamStateSubscription.dispose() },
    { dispose: () => teamActivityPublisher.dispose() },
    { dispose: () => teamManager.dispose() },
    sidebarProvider,
    vscode.window.registerWebviewViewProvider(GitGuardSidebarProvider.viewType, sidebarProvider),
    vscode.commands.registerCommand('gitguard.refresh', async () => {
      await refreshController.runNow('manual');
    }),
    vscode.commands.registerCommand('gitguard.fetch', async () => {
      await refreshController.runNow('fetch');
    }),
    vscode.commands.registerCommand('gitguard.openDashboard', async () => {
      await vscode.commands.executeCommand('gitguard.dashboard.focus');
    }),
    vscode.commands.registerCommand('gitguard.connectGitHub', handleConnectGitHub),
    vscode.commands.registerCommand('gitguard.disconnectGitHub', handleDisconnectGitHub),
    vscode.commands.registerCommand('gitguard.checkGitHubConnection', handleCheckGitHub),
    vscode.commands.registerCommand('gitguard.refreshGitHub', async () => {
      const config = readGitGuardConfig();
      await githubCoordinator.sync(getCurrentRepository(), {
        force: true,
        autoRefreshIntervalMs: config.githubAutoRefreshIntervalMs,
        commitHistoryLimit: config.githubCommitHistoryLimit,
      });
    }),
    vscode.commands.registerCommand('gitguard.team.connectAccount', handleConnectTeamAccount),
    vscode.commands.registerCommand('gitguard.team.createWorkspace', handleCreateTeamWorkspace),
    vscode.commands.registerCommand('gitguard.team.joinWorkspace', handleJoinTeamWorkspace),
    vscode.commands.registerCommand('gitguard.team.listWorkspaces', handleListTeamWorkspaces),
    vscode.commands.registerCommand('gitguard.team.switchWorkspace', handleSwitchTeamWorkspace),
    vscode.commands.registerCommand('gitguard.team.createInvite', handleCreateInvite),
    vscode.commands.registerCommand('gitguard.team.disconnectAccount', handleDisconnectTeamAccount),
    vscode.commands.registerCommand('gitguard.team.pauseSharing', handlePauseTeamSharing),
    vscode.commands.registerCommand('gitguard.team.resumeSharing', handleResumeTeamSharing),
    vscode.commands.registerCommand('gitguard.team.enableSharing', handleEnableTeamSharing),
    vscode.commands.registerCommand('gitguard.team.disableSharing', handleDisableTeamSharing),
    vscode.commands.registerCommand('gitguard.team.leaveWorkspace', handleLeaveTeamWorkspace),
    context.secrets.onDidChange((event) => {
      if (event.key.startsWith('gitguard.github.')) {
        void githubCoordinator.checkAuth();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      refreshController.schedule('workspace');
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      const folderPath = resolveWorkspaceFolderPathForUri(editor?.document.uri);
      if (folderPath) {
        refreshController.notifyEditorWorkspaceChanged(folderPath);
      }
    }),
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (document.uri.scheme === 'file' && !isInsideGitDirectory(document.uri.fsPath)) {
        refreshController.schedule('file-save');
      }
    }),
    vscode.workspace.onDidCreateFiles((event) => {
      if (event.files.some((uri) => uri.scheme === 'file' && !isInsideGitDirectory(uri.fsPath))) {
        refreshController.schedule('file-change');
      }
    }),
    vscode.workspace.onDidDeleteFiles((event) => {
      if (event.files.some((uri) => uri.scheme === 'file' && !isInsideGitDirectory(uri.fsPath))) {
        refreshController.schedule('file-change');
      }
    }),
    vscode.workspace.onDidRenameFiles((event) => {
      if (
        event.files.some(
          (entry) =>
            (entry.oldUri.scheme === 'file' && !isInsideGitDirectory(entry.oldUri.fsPath)) ||
            (entry.newUri.scheme === 'file' && !isInsideGitDirectory(entry.newUri.fsPath)),
        )
      ) {
        refreshController.schedule('file-change');
      }
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('gitguard')) {
        reminderService.resetNotificationHistory();
        refreshController.schedule('config');
        void teamManager.applySettings(readGitGuardConfig().team);
      }
    }),
    gitMetaWatcher,
    gitMetaWatcher.onDidChange(() => refreshController.schedule('git-meta')),
    gitMetaWatcher.onDidCreate(() => refreshController.schedule('git-meta')),
    gitMetaWatcher.onDidDelete(() => refreshController.schedule('git-meta')),
  );

  await refreshController.runNow('startup');
  void teamManager.initialize(readGitGuardConfig().team).then((state) => {
    void syncTeamDashboardToSidebar(state);
  });
}

export async function deactivate(): Promise<void> {
  if (activeExtensionShutdown) {
    const fn = activeExtensionShutdown;
    activeExtensionShutdown = undefined;
    await fn();
  }
}
