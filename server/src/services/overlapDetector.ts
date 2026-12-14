import {
  ActivityScope,
  FileActivityWithProfile,
  FileChangeKind,
} from '../repositories/types';

export type OverlapSeverity = 'HIGH' | 'MEDIUM' | 'LOW';

export interface OverlapDeveloperEntry {
  readonly developerId: string;
  readonly username: string;
  readonly displayName: string | null;
  readonly branchName: string;
  readonly changeKind: FileChangeKind;
  readonly scope: ActivityScope;
  readonly updatedAtIso: string;
}

export interface FileOverlapAlert {
  readonly filePathKey: string;
  readonly isHashed: boolean;
  readonly severity: 'HIGH' | 'MEDIUM';
  readonly reason: string;
  readonly developers: readonly OverlapDeveloperEntry[];
  readonly branches: readonly string[];
  readonly scopes: readonly ActivityScope[];
  readonly lastActivityAtIso: string;
}

const SEVERITY_WEIGHT: Record<'HIGH' | 'MEDIUM', number> = {
  HIGH: 2,
  MEDIUM: 1,
};

/**
 * Classifies overlap risk for a set of branch names across distinct active developers.
 */
export function classifyOverlapSeverity(
  distinctDeveloperCount: number,
  developerBranches: readonly string[],
): OverlapSeverity {
  if (distinctDeveloperCount < 2) {
    return 'LOW';
  }
  const uniqueBranches = new Set(developerBranches);
  // If fewer unique branches than developers, at least two developers share the same branch.
  return uniqueBranches.size < developerBranches.length ? 'HIGH' : 'MEDIUM';
}

/**
 * Detects multi-developer overlapping file activity using path or HMAC keys only.
 * Produces coordination warnings (never claims a guaranteed Git merge conflict).
 */
export function detectFileOverlaps(
  activities: readonly FileActivityWithProfile[],
): FileOverlapAlert[] {
  const byFileKey = new Map<string, FileActivityWithProfile[]>();

  for (const activity of activities) {
    if (activity.presenceStatus === 'offline') {
      continue;
    }
    const bucket = byFileKey.get(activity.filePathKey);
    if (bucket) {
      bucket.push(activity);
    } else {
      byFileKey.set(activity.filePathKey, [activity]);
    }
  }

  const alerts: FileOverlapAlert[] = [];

  for (const [filePathKey, entries] of byFileKey.entries()) {
    // Collapse multiple IDE instances of the same developer on the same branch, keeping latest activity.
    const perDevBranch = new Map<string, FileActivityWithProfile>();
    const distinctDevelopers = new Set<string>();

    for (const entry of entries) {
      distinctDevelopers.add(entry.developerId);
      const key = `${entry.developerId}::${entry.branchName}`;
      const existing = perDevBranch.get(key);
      if (!existing || entry.updatedAt.getTime() > existing.updatedAt.getTime()) {
        perDevBranch.set(key, entry);
      }
    }

    if (distinctDevelopers.size < 2) {
      continue;
    }

    const collapsed = Array.from(perDevBranch.values()).sort((a, b) =>
      a.username.localeCompare(b.username) || a.branchName.localeCompare(b.branchName),
    );

    // Check if any two distinct developers share a branch name.
    const devIdsByBranch = new Map<string, Set<string>>();
    for (const entry of collapsed) {
      const devs = devIdsByBranch.get(entry.branchName) ?? new Set<string>();
      devs.add(entry.developerId);
      devIdsByBranch.set(entry.branchName, devs);
    }
    const hasSameBranchOverlap = Array.from(devIdsByBranch.values()).some((set) => set.size >= 2);
    const severity: 'HIGH' | 'MEDIUM' = hasSameBranchOverlap ? 'HIGH' : 'MEDIUM';

    const isHashed = collapsed.some((item) => item.isHashed);
    const reason =
      severity === 'HIGH'
        ? 'Coordination warning: multiple active developers are modifying this file on the same branch.'
        : 'Coordination warning: multiple active developers are modifying this file across different branches.';

    const branches = Array.from(new Set(collapsed.map((e) => e.branchName))).sort();
    const scopes = Array.from(new Set(collapsed.map((e) => e.scope))).sort() as ActivityScope[];
    const lastMs = Math.max(...collapsed.map((e) => e.updatedAt.getTime()));

    alerts.push({
      filePathKey,
      isHashed,
      severity,
      reason,
      developers: collapsed.map((e) => ({
        developerId: e.developerId,
        username: e.username,
        displayName: e.displayName,
        branchName: e.branchName,
        changeKind: e.changeKind,
        scope: e.scope,
        updatedAtIso: e.updatedAt.toISOString(),
      })),
      branches,
      scopes,
      lastActivityAtIso: new Date(lastMs).toISOString(),
    });
  }

  return alerts.sort(
    (a, b) =>
      SEVERITY_WEIGHT[b.severity] - SEVERITY_WEIGHT[a.severity] ||
      b.lastActivityAtIso.localeCompare(a.lastActivityAtIso) ||
      a.filePathKey.localeCompare(b.filePathKey),
  );
}
