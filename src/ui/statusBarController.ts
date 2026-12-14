import * as vscode from 'vscode';
import { DashboardViewModel } from '../types/git';

function formatTeamStatusLine(teamSharing: DashboardViewModel['teamSharing']): string | null {
  if (!teamSharing) {
    return null;
  }
  switch (teamSharing.status) {
    case 'active':
      return `Team sharing: Active (${teamSharing.workspaceName ?? 'workspace'}, ${teamSharing.pathPrivacyMode === 'hmac-blind-index' ? 'HMAC blind-index' : 'relative paths'}, ${teamSharing.publishedFileCount} active file(s))`;
    case 'paused':
      return `Team sharing: Paused (${teamSharing.workspaceName ?? 'workspace'})`;
    case 'hmac-unavailable':
      return `Team sharing: HMAC key unavailable (${teamSharing.workspaceName ?? 'workspace'})`;
    case 'off':
      return teamSharing.workspaceName
        ? `Team sharing: Off (${teamSharing.workspaceName})`
        : 'Team sharing: Off';
  }
}

function formatTeamBadge(teamSharing: DashboardViewModel['teamSharing']): string {
  if (!teamSharing) {
    return '';
  }
  if (teamSharing.status === 'active') {
    return ' · Team ON';
  }
  if (teamSharing.status === 'paused') {
    return ' · Team PAUSED';
  }
  if (teamSharing.status === 'hmac-unavailable') {
    return ' · Team HMAC UNAVAILABLE';
  }
  return '';
}

/**
 * Displays GitGuard's active repository branch, sync counts, and working tree status in the IDE status bar.
 */
export class StatusBarController implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;

  public constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.command = 'gitguard.openDashboard';
    this.item.name = 'GuitGuardX';
    this.item.text = '$(shield) GuitGuardX';
    this.item.tooltip = 'GuitGuardX: Initializing repository status...';
    this.item.show();
  }

  public update(model: DashboardViewModel): void {
    const { state, reminders, teamSharing } = model;
    const teamBadge = formatTeamBadge(teamSharing);
    const teamLine = formatTeamStatusLine(teamSharing);

    switch (state.kind) {
      case 'ready': {
        const { repository } = state;
        const { workingTree, branchName, repositoryName, remote } = repository;
        const ahead = remote.aheadCount ?? 0;
        const behind = remote.behindCount ?? 0;

        const hasAlert = reminders.some((item) => item.severity === 'alert') || workingTree.conflictedCount > 0;
        const statusIcon = hasAlert
          ? '$(warning)'
          : workingTree.isClean
            ? '$(check)'
            : '$(circle-filled)';

        const changeSuffix = workingTree.isClean ? '' : ` (${workingTree.totalChangedCount})`;
        const syncSuffix =
          remote.upstreamName && (ahead > 0 || behind > 0)
            ? ` ↑${ahead} ↓${behind}`
            : '';

        this.item.text = `$(shield) ${branchName} ${statusIcon}${changeSuffix}${syncSuffix}${teamBadge}`;

        const syncText = remote.upstreamName
          ? `Upstream: ${remote.upstreamName} (↑${ahead} outgoing / ↓${behind} incoming)`
          : remote.hasRemote
            ? `Remote "${remote.remoteName ?? 'origin'}" configured (no upstream tracking branch)`
            : 'Local repository (no remote configured)';

        const treeText = workingTree.isClean
          ? 'Working tree clean'
          : `${workingTree.totalChangedCount} changed (${workingTree.stagedCount} staged, ${workingTree.unstagedCount} unstaged, ${workingTree.untrackedCount} untracked, ${workingTree.conflictedCount} conflicted)`;

        const reminderText =
          reminders.length > 0
            ? `Active reminders: ${reminders.length}`
            : 'No active push reminders';

        this.item.tooltip = [
          `GuitGuardX — ${repositoryName}`,
          `Branch: ${branchName}`,
          treeText,
          syncText,
          reminderText,
          ...(teamLine ? [teamLine] : []),
          'Click to open GuitGuardX Dashboard',
        ].join('\n');
        break;
      }
      case 'no-workspace':
        this.item.text = '$(shield) GuitGuardX: No Workspace';
        this.item.tooltip = state.message;
        break;
      case 'not-a-git-repo':
        this.item.text = '$(shield) GuitGuardX: Not a Git Repo';
        this.item.tooltip = state.message;
        break;
      case 'git-unavailable':
      case 'error':
        this.item.text = '$(warning) GuitGuardX';
        this.item.tooltip = state.message;
        break;
    }
  }

  public dispose(): void {
    this.item.dispose();
  }
}
