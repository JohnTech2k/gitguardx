import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  GitRepositoryDetector,
  parseGitLogOutput,
} from '../src/git/gitRepositoryDetector';
import { IGitExecutor, sanitizeGitMessage } from '../src/git/gitExecutor';
import { PushReminderService } from '../src/monitoring/pushReminderService';
import { RefreshController } from '../src/monitoring/refreshController';
import { ReminderSettings, RepositorySnapshot } from '../src/types/git';

function createSnapshot(overrides: Partial<RepositorySnapshot> = {}): RepositorySnapshot {
  return {
    repositoryName: 'sample-repo',
    repositoryRoot: '/tmp/sample-repo',
    workspaceFolderPath: '/tmp/sample-repo',
    branchName: 'main',
    branchState: 'branch',
    headCommitShort: '1234567',
    workingTree: {
      isClean: true,
      stagedCount: 0,
      unstagedCount: 0,
      modifiedCount: 0,
      addedCount: 0,
      deletedCount: 0,
      renamedCount: 0,
      untrackedCount: 0,
      conflictedCount: 0,
      totalChangedCount: 0,
      files: [],
    },
    remote: {
      hasRemote: true,
      remoteName: 'origin',
      upstreamName: 'origin/main',
      aheadCount: 0,
      behindCount: 0,
      outgoingCommits: [],
      incomingCommits: [],
      fetchStatus: {
        state: 'succeeded',
        lastAttemptIso: '2026-12-13T10:00:00.000Z',
        lastSuccessIso: '2026-12-13T10:00:00.000Z',
        errorMessage: null,
      },
    },
    recentCommits: [],
    detectedAtIso: '2026-12-13T10:00:00.000Z',
    ...overrides,
  };
}

const DEFAULT_SETTINGS: ReminderSettings = {
  enabled: true,
  frequencyMinutes: 30,
  pendingChangesThresholdMinutes: 30,
  unpushedCommitThreshold: 1,
};

describe('parseGitLogOutput and credential sanitization', () => {
  it('parses structured commit log output safely even when subjects contain pipes', () => {
    const raw = [
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\x1faaaaaaa\x1ffeat: support a | b syntax\x1fAlice\x1f2026-12-13T12:00:00Z\x1e',
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\x1fbbbbbbb\x1ffix: edge case\x1fBob\x1f2026-12-13T11:00:00Z\x1e',
    ].join('\n');

    const commits = parseGitLogOutput(raw);
    assert.equal(commits.length, 2);
    assert.equal(commits[0].shortHash, 'aaaaaaa');
    assert.equal(commits[0].subject, 'feat: support a | b syntax');
    assert.equal(commits[1].authorName, 'Bob');
  });

  it('redacts embedded credentials in remote URLs', () => {
    const sanitized = sanitizeGitMessage(
      'fatal: unable to access https://octocat:ghp_secret123@github.com/org/repo.git/',
    );
    assert.equal(
      sanitized,
      'fatal: unable to access https://***:***@github.com/org/repo.git/',
    );
  });
});

describe('Outgoing and incoming commit detection with real bare remote', () => {
  it('detects outgoing unpushed commits and safely fetches incoming remote commits', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitguard-remote-test-'));
    const bareDir = path.join(rootDir, 'remote.git');
    const devADir = path.join(rootDir, 'dev-a');
    const devBDir = path.join(rootDir, 'dev-b');

    try {
      execFileSync('git', ['init', '--bare', '--initial-branch=main', bareDir]);
      execFileSync('git', ['clone', bareDir, devADir]);
      execFileSync('git', ['config', 'user.email', 'a@gitguard.local'], { cwd: devADir });
      execFileSync('git', ['config', 'user.name', 'Dev A'], { cwd: devADir });

      fs.writeFileSync(path.join(devADir, 'index.ts'), 'export const a = 1;\n', 'utf8');
      execFileSync('git', ['add', 'index.ts'], { cwd: devADir });
      execFileSync('git', ['commit', '-m', 'Seed main'], { cwd: devADir });
      execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: devADir });

      // Clone second developer copy before Dev A adds a local commit.
      execFileSync('git', ['clone', bareDir, devBDir]);
      execFileSync('git', ['config', 'user.email', 'b@gitguard.local'], { cwd: devBDir });
      execFileSync('git', ['config', 'user.name', 'Dev B'], { cwd: devBDir });

      // Dev A creates an unpushed local commit.
      fs.writeFileSync(path.join(devADir, 'local.ts'), 'export const local = true;\n', 'utf8');
      execFileSync('git', ['add', 'local.ts'], { cwd: devADir });
      execFileSync('git', ['commit', '-m', 'Local unpushed work'], { cwd: devADir });

      // Dev B pushes a new commit to the shared remote.
      fs.writeFileSync(path.join(devBDir, 'remote.ts'), 'export const remote = true;\n', 'utf8');
      execFileSync('git', ['add', 'remote.ts'], { cwd: devBDir });
      execFileSync('git', ['commit', '-m', 'Remote teammate update'], { cwd: devBDir });
      execFileSync('git', ['push', 'origin', 'main'], { cwd: devBDir });

      const detector = new GitRepositoryDetector();

      // Local-only check sees outgoing commit before fetch.
      const beforeFetch = await detector.detect(devADir, { fetchMode: 'none' });
      assert.equal(beforeFetch.kind, 'ready');
      assert.equal(beforeFetch.repository.remote.aheadCount, 1);
      assert.equal(beforeFetch.repository.remote.outgoingCommits.length, 1);
      assert.equal(
        beforeFetch.repository.remote.outgoingCommits[0].subject,
        'Local unpushed work',
      );
      assert.equal(beforeFetch.repository.remote.behindCount, 0);

      // Safe fetch detects incoming commit without pulling/merging into local branch.
      const afterFetch = await detector.detect(devADir, { fetchMode: 'force' });
      assert.equal(afterFetch.kind, 'ready');
      assert.equal(afterFetch.repository.remote.fetchStatus.state, 'succeeded');
      assert.equal(afterFetch.repository.remote.aheadCount, 1);
      assert.equal(afterFetch.repository.remote.behindCount, 1);
      assert.equal(afterFetch.repository.remote.incomingCommits.length, 1);
      assert.equal(
        afterFetch.repository.remote.incomingCommits[0].subject,
        'Remote teammate update',
      );
      // Confirm Dev A's working tree did NOT automatically receive remote.ts (no auto-pull).
      assert.equal(fs.existsSync(path.join(devADir, 'remote.ts')), false);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('handles offline or failing fetch gracefully while still returning local status', async () => {
    const failingFetchExecutor: IGitExecutor = {
      async run(args) {
        if (args[0] === 'rev-parse') {
          return { exitCode: 0, stdout: '/tmp/offline-repo\n', stderr: '', notFound: false };
        }
        if (args[0] === 'remote') {
          return { exitCode: 0, stdout: 'origin\n', stderr: '', notFound: false };
        }
        if (args[0] === 'status') {
          return {
            exitCode: 0,
            stdout: '# branch.oid 1234567890\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +1 -0\0',
            stderr: '',
            notFound: false,
          };
        }
        if (args[0] === 'config') {
          return { exitCode: 0, stdout: 'origin\n', stderr: '', notFound: false };
        }
        if (args[0] === 'fetch') {
          return {
            exitCode: 128,
            stdout: '',
            stderr: 'fatal: could not resolve host https://user:tok@github.com',
            notFound: false,
          };
        }
        if (args[0] === 'log') {
          return {
            exitCode: 0,
            stdout: '1234567890\x1f1234567\x1fOffline commit\x1fDev\x1f2026-12-13T10:00:00Z\x1e',
            stderr: '',
            notFound: false,
          };
        }
        return { exitCode: 0, stdout: '', stderr: '', notFound: false };
      },
    };

    const detector = new GitRepositoryDetector(failingFetchExecutor);
    const state = await detector.detect('/tmp/offline-repo', { fetchMode: 'force' });
    assert.equal(state.kind, 'ready');
    assert.equal(state.repository.remote.fetchStatus.state, 'failed');
    assert.match(state.repository.remote.fetchStatus.errorMessage ?? '', /could not resolve host/);
    assert.equal(state.repository.remote.aheadCount, 1);
    assert.equal(state.repository.remote.outgoingCommits[0].subject, 'Offline commit');
  });
});

describe('PushReminderService', () => {
  it('evaluates unpushed, diverged, and long-pending changes and deduplicates notifications', () => {
    const service = new PushReminderService();
    const baseSnapshot = createSnapshot({
      workingTree: {
        isClean: false,
        stagedCount: 0,
        unstagedCount: 1,
        modifiedCount: 1,
        addedCount: 0,
        deletedCount: 0,
        renamedCount: 0,
        untrackedCount: 0,
        conflictedCount: 0,
        totalChangedCount: 1,
        files: [
          {
            path: 'src/index.ts',
            indexStatus: '.',
            worktreeStatus: 'M',
            staged: false,
            unstaged: true,
            untracked: false,
            conflicted: false,
            kind: 'modified',
          },
        ],
      },
      remote: {
        hasRemote: true,
        remoteName: 'origin',
        upstreamName: 'origin/main',
        aheadCount: 2,
        behindCount: 1,
        outgoingCommits: [],
        incomingCommits: [],
        fetchStatus: {
          state: 'succeeded',
          lastAttemptIso: null,
          lastSuccessIso: null,
          errorMessage: null,
        },
      },
    });

    const settings: ReminderSettings = {
      ...DEFAULT_SETTINGS,
      pendingChangesThresholdMinutes: 15,
      frequencyMinutes: 30,
    };

    const t0 = 1_000_000;
    const firstEval = service.evaluate(baseSnapshot, settings, t0);
    assert.equal(firstEval.some((r) => r.category === 'branch-sync' && r.severity === 'alert'), true);
    assert.equal(firstEval.some((r) => r.category === 'unpushed-commits'), true);
    assert.equal(firstEval.some((r) => r.category === 'long-pending-changes'), false);

    // First popup fires for highest-severity reminder (branch-sync).
    const firstPopup = service.selectNotificationToEmit(firstEval, settings, t0);
    assert.ok(firstPopup);
    assert.equal(firstPopup.category, 'branch-sync');

    // After 15 minutes, long-pending-changes reminder activates, but popup is throttled within 30m cooldown.
    const twentyMinEval = service.evaluate(baseSnapshot, settings, t0 + 20 * 60_000);
    assert.equal(twentyMinEval.some((r) => r.category === 'long-pending-changes'), true);
    const throttled = service.selectNotificationToEmit(twentyMinEval, settings, t0 + 20 * 60_000);
    assert.equal(throttled, null);

    // After cooldown expires (35m), the next unnotified warning (unpushed-commits) fires once.
    const secondPopup = service.selectNotificationToEmit(twentyMinEval, settings, t0 + 35 * 60_000);
    assert.ok(secondPopup);
    assert.equal(secondPopup.category, 'unpushed-commits');

    // After another cooldown (70m), the remaining unnotified warning (long-pending-changes) fires once.
    const thirdPopup = service.selectNotificationToEmit(twentyMinEval, settings, t0 + 70 * 60_000);
    assert.ok(thirdPopup);
    assert.equal(thirdPopup.category, 'long-pending-changes');

    // Once all active reminders have been notified, unchanged state does not re-fire.
    const repeatPopup = service.selectNotificationToEmit(twentyMinEval, settings, t0 + 105 * 60_000);
    assert.equal(repeatPopup, null);

    // Disabled reminders never emit popups.
    const disabled = service.selectNotificationToEmit(
      twentyMinEval,
      { ...settings, enabled: false },
      t0 + 140 * 60_000,
    );
    assert.equal(disabled, null);
  });
});

describe('RefreshController', () => {
  it('debounces rapid events and ignores same-workspace editor switches', async () => {
    const triggers: string[] = [];
    const controller = new RefreshController(async ({ trigger }) => {
      triggers.push(trigger);
    }, 30);

    controller.setActiveWorkspacePath('/repo-a');
    assert.equal(controller.notifyEditorWorkspaceChanged('/repo-a'), false);
    assert.equal(controller.notifyEditorWorkspaceChanged('/repo-b'), true);

    controller.schedule('file-save');
    controller.schedule('file-change');
    controller.schedule('git-meta');

    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(triggers, ['git-meta']);
    controller.dispose();
  });

  it('coalesces a follow-up trigger arriving while refresh is in-flight', async () => {
    const triggers: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const controller = new RefreshController(async ({ trigger }) => {
      triggers.push(trigger);
      if (triggers.length === 1) {
        await firstGate;
      }
    }, 20);

    const firstRun = controller.runNow('manual');
    const secondRun = controller.runNow('fetch');
    releaseFirst();
    await Promise.all([firstRun, secondRun]);
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepEqual(triggers, ['manual', 'fetch']);
    controller.dispose();
  });
});
