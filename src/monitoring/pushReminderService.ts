import {
  PushReminder,
  ReminderSettings,
  ReminderSeverity,
  RepositorySnapshot,
} from '../types/git';

const SEVERITY_RANK: Record<ReminderSeverity, number> = {
  alert: 3,
  warning: 2,
  info: 1,
};

/**
 * Evaluates repository state for actionable push, sync, and pending-change reminders.
 * Tracks when working-tree changes started and deduplicates/throttles toast notifications.
 */
export class PushReminderService {
  private readonly dirtySinceByRepoBranch = new Map<string, number>();
  private readonly notifiedIds = new Set<string>();
  private lastNotifiedAtMs = 0;

  public evaluate(
    snapshot: RepositorySnapshot,
    settings: ReminderSettings,
    nowMs: number = Date.now(),
  ): PushReminder[] {
    const reminders: PushReminder[] = [];
    const repoBranchKey = `${snapshot.repositoryRoot}::${snapshot.branchName}`;

    if (snapshot.workingTree.isClean) {
      this.dirtySinceByRepoBranch.delete(repoBranchKey);
    } else if (!this.dirtySinceByRepoBranch.has(repoBranchKey)) {
      this.dirtySinceByRepoBranch.set(repoBranchKey, nowMs);
    }

    const ahead = snapshot.remote.aheadCount ?? 0;
    const behind = snapshot.remote.behindCount ?? 0;
    const upstream = snapshot.remote.upstreamName;

    if (upstream && ahead > 0 && behind > 0) {
      reminders.push({
        id: `branch-sync-diverged:${repoBranchKey}:${ahead}:${behind}`,
        category: 'branch-sync',
        severity: 'alert',
        title: 'Branch Diverged From Upstream',
        message: `Local branch "${snapshot.branchName}" is ${ahead} commit(s) ahead and ${behind} commit(s) behind "${upstream}".`,
        recommendedAction:
          'Review incoming and outgoing commits, then merge or rebase locally before pushing.',
      });
    } else if (upstream && behind > 0) {
      reminders.push({
        id: `branch-sync-behind:${repoBranchKey}:${behind}`,
        category: 'branch-sync',
        severity: 'warning',
        title: 'Branch Behind Upstream',
        message: `Local branch "${snapshot.branchName}" is ${behind} commit(s) behind "${upstream}".`,
        recommendedAction:
          'Review incoming commits and integrate remote updates before editing further.',
      });
    }

    if (upstream && ahead >= settings.unpushedCommitThreshold) {
      const severity: ReminderSeverity =
        behind > 0 || ahead >= Math.max(3, settings.unpushedCommitThreshold + 2)
          ? 'warning'
          : 'info';

      reminders.push({
        id: `unpushed:${repoBranchKey}:${ahead}:${snapshot.headCommitShort ?? 'none'}`,
        category: 'unpushed-commits',
        severity,
        title: 'Unpushed Commits Waiting',
        message: `${ahead} local commit(s) on "${snapshot.branchName}" have not been pushed to "${upstream}".`,
        recommendedAction: 'Inspect outgoing commits and push when ready.',
      });
    }

    if (
      snapshot.remote.hasRemote &&
      !upstream &&
      snapshot.branchState === 'branch' &&
      (!snapshot.workingTree.isClean || snapshot.recentCommits.length > 0)
    ) {
      reminders.push({
        id: `no-upstream:${repoBranchKey}`,
        category: 'no-upstream',
        severity: 'info',
        title: 'No Upstream Branch Configured',
        message: `Branch "${snapshot.branchName}" has no upstream tracking branch on "${snapshot.remote.remoteName ?? 'remote'}".`,
        recommendedAction: 'Set an upstream branch when ready to share or track remote updates.',
      });
    }

    const dirtySinceMs = this.dirtySinceByRepoBranch.get(repoBranchKey);
    if (dirtySinceMs !== undefined && !snapshot.workingTree.isClean) {
      const elapsedMinutes = Math.floor((nowMs - dirtySinceMs) / 60_000);
      if (elapsedMinutes >= settings.pendingChangesThresholdMinutes) {
        reminders.push({
          id: `long-pending:${repoBranchKey}:${snapshot.workingTree.totalChangedCount}`,
          category: 'long-pending-changes',
          severity: 'warning',
          title: 'Long-Pending Uncommitted Changes',
          message: `${snapshot.workingTree.totalChangedCount} file(s) have remained uncommitted for ${elapsedMinutes} minute(s).`,
          recommendedAction: 'Commit completed work or stash changes to keep your branch clean.',
        });
      }
    }

    return reminders.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
  }

  /**
   * Returns the highest-priority unnotified reminder to emit as an IDE popup,
   * respecting enablement, unchanged-state deduplication, and configured cooldown frequency.
   */
  public selectNotificationToEmit(
    reminders: readonly PushReminder[],
    settings: ReminderSettings,
    nowMs: number = Date.now(),
  ): PushReminder | null {
    const activeIds = new Set(reminders.map((item) => item.id));
    for (const previousId of this.notifiedIds) {
      if (!activeIds.has(previousId)) {
        this.notifiedIds.delete(previousId);
      }
    }

    if (!settings.enabled || reminders.length === 0) {
      return null;
    }

    const actionable = reminders.filter((item) => item.category !== 'no-upstream');
    const candidate = actionable.find((item) => !this.notifiedIds.has(item.id));
    if (!candidate) {
      return null;
    }

    const cooldownMs = Math.max(1, settings.frequencyMinutes) * 60_000;
    if (this.lastNotifiedAtMs > 0 && nowMs - this.lastNotifiedAtMs < cooldownMs) {
      return null;
    }

    this.notifiedIds.add(candidate.id);
    this.lastNotifiedAtMs = nowMs;
    return candidate;
  }

  public resetNotificationHistory(): void {
    this.notifiedIds.clear();
    this.lastNotifiedAtMs = 0;
  }
}
