import * as path from 'node:path';
import * as vscode from 'vscode';
import { DetectOptions, FetchMode, GitRepositoryDetector } from './git/gitRepositoryDetector';
import { PushReminderService } from './monitoring/pushReminderService';
import { RefreshController, RefreshTrigger } from './monitoring/refreshController';
import { GitGuardSidebarProvider } from './ui/sidebarProvider';
import { StatusBarController } from './ui/statusBarController';
import { DashboardViewModel, PushReminder, ReminderSettings } from './types/git';

const REFRESH_DEBOUNCE_MS = 400;

interface GitGuardRuntimeConfig {
  readonly reminders: ReminderSettings;
  readonly autoFetchOnRefresh: boolean;
  readonly fetchIntervalMs: number;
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
  };
}

function isInsideGitDirectory(fsPath: string): boolean {
  const segments = fsPath.split(path.sep);
  return segments.includes('.git');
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
  if ((trigger === 'manual' || trigger === 'startup' || trigger === 'workspace') && config.autoFetchOnRefresh) {
    return 'if-due';
  }
  return 'none';
}

async function emitReminderPopup(reminder: PushReminder): Promise<void> {
  const title = `GitGuard: ${reminder.title} — ${reminder.message}`;
  const actionOpen = 'Open GitGuard';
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
  const detector = new GitRepositoryDetector();
  const reminderService = new PushReminderService();
  const statusBar = new StatusBarController();

  let latestSequence = 0;

  const sidebarProvider = new GitGuardSidebarProvider(
    context.extensionUri,
    async () => refreshController.runNow('manual'),
    async () => refreshController.runNow('fetch'),
    async () => {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'gitguard');
    },
  );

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

    const reminders =
      state.kind === 'ready'
        ? reminderService.evaluate(state.repository, config.reminders)
        : [];

    const viewModel: DashboardViewModel = {
      state,
      reminders,
      remindersEnabled: config.reminders.enabled,
    };

    statusBar.update(viewModel);
    sidebarProvider.updateModel(viewModel);

    const notification = reminderService.selectNotificationToEmit(reminders, config.reminders);
    if (notification) {
      void emitReminderPopup(notification);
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
