import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { parseServerConfig } from '../src/config/env';
import {
  ValidationError,
  validateFileActivitySyncPayload,
  validatePresenceUpdatePayload,
  validateWsClientMessage,
} from '../src/http/validation';
import { InMemoryTeamRepository } from '../src/repositories/inMemoryTeamRepository';
import { CleanupScheduler } from '../src/services/cleanupScheduler';
import { CollaborationService } from '../src/services/collaborationService';
import { detectFileOverlaps } from '../src/services/overlapDetector';

const TEST_SECRET = 'stage2_test_secret_at_least_32_characters_long';

describe('Stage 2: File Activity Validation, Overlap Detection & TTL Cleanup', () => {
  it('rejects absolute paths, Windows drives, backslashes, traversal, and source-code payloads', () => {
    for (const badPath of [
      '/etc/passwd',
      'C:\\repo\\app.ts',
      'src\\app.ts',
      '../secret.ts',
      'src/../../escape.ts',
      'src/./index.ts',
      'src/',
      'x'.repeat(513),
    ]) {
      assert.throws(
        () =>
          validateFileActivitySyncPayload({
            branchName: 'main',
            files: [{ pathKey: badPath, isHashed: false, changeKind: 'modified', scope: 'working_tree' }],
          }),
        (err: unknown) => err instanceof ValidationError,
        `Expected rejection for path: ${badPath}`,
      );
    }

    assert.throws(
      () =>
        validateFileActivitySyncPayload({
          branchName: 'main',
          files: [
            {
              pathKey: 'src/app.ts',
              isHashed: false,
              changeKind: 'modified',
              scope: 'working_tree',
              diff: '@@ -1,1 +1,1 @@',
            },
          ],
        }),
      (err: unknown) => err instanceof ValidationError && /prohibited/.test(err.message),
    );

    assert.throws(
      () =>
        validateWsClientMessage({
          type: 'presence_update',
          payload: {
            branchName: 'main',
            branchState: 'branch',
            sourceCode: 'console.log(1)',
          },
        }),
      (err: unknown) => err instanceof ValidationError && /prohibited/.test(err.message),
    );

    const validPresence = validatePresenceUpdatePayload({
      branchName: 'feat/ws',
      branchState: 'branch',
      baseBranch: 'main',
      headCommitShort: 'abcdef123456',
      aheadCount: 2,
      behindCount: 1,
      status: 'online',
    });
    assert.equal(validPresence.headCommitShort, 'abcdef1');
  });

  it('classifies same-branch (HIGH), cross-branch (MEDIUM), and HMAC blind-indexed overlaps', () => {
    const now = new Date('2026-12-14T10:00:00.000Z');
    const hmacKey = 'workspace-blind-index-secret';
    const hashedAuthPath = createHmac('sha256', hmacKey).update('src/auth.ts').digest('hex');

    const overlaps = detectFileOverlaps([
      // Same-branch overlap -> HIGH
      {
        workspaceId: 'ws-1',
        developerId: 'dev-a',
        clientInstanceId: 'a-1',
        branchName: 'main',
        filePathKey: 'src/server.ts',
        isHashed: false,
        changeKind: 'modified',
        scope: 'working_tree',
        updatedAt: now,
        username: 'alice',
        displayName: 'Alice',
        presenceStatus: 'online',
      },
      {
        workspaceId: 'ws-1',
        developerId: 'dev-b',
        clientInstanceId: 'b-1',
        branchName: 'main',
        filePathKey: 'src/server.ts',
        isHashed: false,
        changeKind: 'added',
        scope: 'unpushed_commit',
        updatedAt: now,
        username: 'bob',
        displayName: 'Bob',
        presenceStatus: 'idle',
      },
      // Cross-branch HMAC overlap -> MEDIUM
      {
        workspaceId: 'ws-1',
        developerId: 'dev-a',
        clientInstanceId: 'a-1',
        branchName: 'feat/login',
        filePathKey: hashedAuthPath,
        isHashed: true,
        changeKind: 'modified',
        scope: 'working_tree',
        updatedAt: now,
        username: 'alice',
        displayName: 'Alice',
        presenceStatus: 'online',
      },
      {
        workspaceId: 'ws-1',
        developerId: 'dev-b',
        clientInstanceId: 'b-1',
        branchName: 'fix/oauth',
        filePathKey: hashedAuthPath,
        isHashed: true,
        changeKind: 'modified',
        scope: 'working_tree',
        updatedAt: now,
        username: 'bob',
        displayName: 'Bob',
        presenceStatus: 'online',
      },
      // Single developer with 2 IDE instances -> NOT a multi-developer overlap
      {
        workspaceId: 'ws-1',
        developerId: 'dev-a',
        clientInstanceId: 'a-1',
        branchName: 'main',
        filePathKey: 'README.md',
        isHashed: false,
        changeKind: 'modified',
        scope: 'working_tree',
        updatedAt: now,
        username: 'alice',
        displayName: 'Alice',
        presenceStatus: 'online',
      },
      {
        workspaceId: 'ws-1',
        developerId: 'dev-a',
        clientInstanceId: 'a-2',
        branchName: 'feat/docs',
        filePathKey: 'README.md',
        isHashed: false,
        changeKind: 'modified',
        scope: 'working_tree',
        updatedAt: now,
        username: 'alice',
        displayName: 'Alice',
        presenceStatus: 'online',
      },
      // Offline developer entry -> ignored
      {
        workspaceId: 'ws-1',
        developerId: 'dev-c',
        clientInstanceId: 'c-1',
        branchName: 'main',
        filePathKey: 'src/only-one-online.ts',
        isHashed: false,
        changeKind: 'modified',
        scope: 'working_tree',
        updatedAt: now,
        username: 'carol',
        displayName: 'Carol',
        presenceStatus: 'offline',
      },
      {
        workspaceId: 'ws-1',
        developerId: 'dev-a',
        clientInstanceId: 'a-1',
        branchName: 'main',
        filePathKey: 'src/only-one-online.ts',
        isHashed: false,
        changeKind: 'modified',
        scope: 'working_tree',
        updatedAt: now,
        username: 'alice',
        displayName: 'Alice',
        presenceStatus: 'online',
      },
    ]);

    assert.equal(overlaps.length, 2);
    assert.equal(overlaps[0].filePathKey, 'src/server.ts');
    assert.equal(overlaps[0].severity, 'HIGH');
    assert.equal(overlaps[0].developers.length, 2);

    assert.equal(overlaps[1].filePathKey, hashedAuthPath);
    assert.equal(overlaps[1].isHashed, true);
    assert.equal(overlaps[1].severity, 'MEDIUM');
    assert.deepEqual(overlaps[1].branches, ['feat/login', 'fix/oauth']);
  });

  it('transitions stale presence online -> idle -> offline and purges expired activity while preserving active instances', async () => {
    const repo = new InMemoryTeamRepository();
    const config = parseServerConfig({
      NODE_ENV: 'test',
      PORT: '8787',
      SESSION_SIGNING_SECRET: TEST_SECRET,
      PRESENCE_IDLE_SECONDS: '60',
      PRESENCE_TTL_SECONDS: '180',
      ACTIVITY_RETENTION_HOURS: '1',
    });

    const alice = await repo.upsertGitHubDeveloper({
      githubUserId: 1,
      username: 'alice',
      displayName: 'Alice',
    });
    const { workspace } = await repo.createWorkspace({
      name: 'Retention Test',
      repoCanonicalId: 'github.com/org/repo',
      defaultTargetBranch: 'main',
      hashFilePaths: false,
      createdByDeveloperId: alice.id,
    });

    const t0 = new Date('2026-12-14T10:00:00.000Z');
    await repo.createSession({
      developerId: alice.id,
      tokenHash: 'hash-laptop',
      clientInstanceId: 'alice-laptop',
      expiresAt: new Date(t0.getTime() + 3600_000),
    });

    // Instance 1: stale; Instance 2: active
    await repo.upsertPresence({
      workspaceId: workspace.id,
      developerId: alice.id,
      clientInstanceId: 'alice-laptop',
      branchName: 'main',
      branchState: 'branch',
      baseBranch: 'main',
      headCommitShort: '1111111',
      aheadCount: 0,
      behindCount: 0,
      status: 'online',
      now: t0,
    });
    await repo.replaceClientFileActivities({
      workspaceId: workspace.id,
      developerId: alice.id,
      clientInstanceId: 'alice-laptop',
      branchName: 'main',
      files: [{ pathKey: 'src/a.ts', isHashed: false, changeKind: 'modified', scope: 'working_tree' }],
      now: t0,
    });

    await repo.upsertPresence({
      workspaceId: workspace.id,
      developerId: alice.id,
      clientInstanceId: 'alice-desktop',
      branchName: 'feat/b',
      branchState: 'branch',
      baseBranch: 'main',
      headCommitShort: '2222222',
      aheadCount: 1,
      behindCount: 0,
      status: 'online',
      now: new Date(t0.getTime() + 170_000),
    });

    const collab = new CollaborationService(repo, config);
    const scheduler = new CleanupScheduler(collab, 60);

    // At +70s: laptop -> idle, desktop -> still online
    const idleRun = await scheduler.runOnce(new Date(t0.getTime() + 70_000));
    assert.equal(idleRun?.markedIdleCount, 1);
    let pres = await repo.listPresenceForWorkspace(workspace.id);
    assert.equal(pres.find((p) => p.clientInstanceId === 'alice-laptop')?.status, 'idle');
    assert.equal(pres.find((p) => p.clientInstanceId === 'alice-desktop')?.status, 'online');

    // At +200s: laptop -> offline & its activity purged; desktop -> still online; session preserved
    const offlineRun = await scheduler.runOnce(new Date(t0.getTime() + 200_000));
    assert.equal(offlineRun?.markedOfflineCount, 1);
    assert.equal(offlineRun?.purgedActivitiesCount, 1);
    pres = await repo.listPresenceForWorkspace(workspace.id);
    assert.equal(pres.find((p) => p.clientInstanceId === 'alice-laptop')?.status, 'offline');
    assert.equal(pres.find((p) => p.clientInstanceId === 'alice-desktop')?.status, 'online');
    assert.equal((await repo.listFileActivitiesForWorkspace(workspace.id)).length, 0);
    assert.ok(await repo.findActiveSessionByTokenHash('hash-laptop', new Date(t0.getTime() + 200_000)));
  });
});
