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
import {
  DashboardViewModel,
  PushReminder,
  ReminderSettings,
  RepositorySnapshot,
  WorkspaceGitState,
} from './types/git';
import { GitHubDashboardData } from './types/github';
import { GitGuardSidebarProvider } from './ui/sidebarProvider';
import { StatusBarController } from './ui/statusBarController';

const REFRESH_DEBOUNCE_MS = 400;

interface GitGuardRuntimeConfig {
  readonly reminders: ReminderSettings;
  readonly autoFetchOnRefresh: boolean;
  readonly fetchIntervalMs: number;
  readonly githubOAuthClientId: string;
  readonly githubAutoRefreshIntervalMs: number;
  readonly githubCommitHistoryLimit: number;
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

  const { pushModelUpdate } = createExtensionServices();
  let latestSequence = 0;
  let latestLocalState: WorkspaceGitState = {
    kind: 'no-workspace',
    message: 'Inspecting workspace...',
  };
  let latestReminders: readonly PushReminder[] = [];

  const getCurrentRepository = (): RepositorySnapshot | null =>
    latestLocalState.kind === 'ready' ? latestLocalState.repository : null;

  const renderAll = (githubData: GitHubDashboardData): void => {
    const config = readGitGuardConfig();
    const viewModel: DashboardViewModel = {
      state: latestLocalState,
      reminders: latestReminders,
      remindersEnabled: config.reminders.enabled,
      github: githubData,
    };
    pushModelUpdate(statusBar, sidebarProvider, viewModel);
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
    context.secrets.onDidChange(() => {
      void githubCoordinator.checkAuth();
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
      }
    }),
    gitMetaWatcher,
    gitMetaWatcher.onDidChange(() => refreshController.schedule('git-meta')),
    gitMetaWatcher.onDidCreate(() => refreshController.schedule('git-meta')),
    gitMetaWatcher.onDidDelete(() => refreshController.schedule('git-meta')),
  );

  await refreshController.runNow('startup');
}

export function deactivate(): void {
  // All resources are cleaned up via context.subscriptions.
}
