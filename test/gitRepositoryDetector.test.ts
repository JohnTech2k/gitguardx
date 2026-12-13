import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  GitRepositoryDetector,
  parsePorcelainV2Status,
} from '../src/git/gitRepositoryDetector';
import { IGitExecutor } from '../src/git/gitExecutor';
import { createNonce, escapeHtml } from '../src/utils/html';

describe('parsePorcelainV2Status', () => {
  it('parses clean repository with upstream and ahead/behind counts', () => {
    const output = [
      '# branch.oid 1234567890abcdef1234567890abcdef12345678',
      '# branch.head main',
      '# branch.upstream origin/main',
      '# branch.ab +2 -1',
    ].join('\n');

    const parsed = parsePorcelainV2Status(output);
    assert.equal(parsed.branchName, 'main');
    assert.equal(parsed.branchState, 'branch');
    assert.equal(parsed.headCommitShort, '1234567');
    assert.equal(parsed.upstreamName, 'origin/main');
    assert.equal(parsed.aheadCount, 2);
    assert.equal(parsed.behindCount, 1);
    assert.equal(parsed.workingTree.isClean, true);
    assert.equal(parsed.workingTree.totalChangedCount, 0);
    assert.deepEqual(parsed.workingTree.files, []);
  });

  it('parses staged, unstaged, added, deleted, renamed, conflicted, and untracked entries', () => {
    const output = [
      '# branch.oid abcdef1234567890',
      '# branch.head feat/conflict-check',
      '1 A. N... 000000 100644 100644 0000000 abcdef2 src/added.ts',
      '1 .D N... 100644 100644 000000 abcdef1 abcdef1 src/deleted.ts',
      '1 MM N... 100644 100644 100644 abcdef1 abcdef2 src/modified.ts',
      '2 R. N... 100644 100644 100644 abcdef1 abcdef2 R100 src/new.ts\tsrc/old.ts',
      'u UU N... 100644 100644 100644 100644 abcdef1 abcdef2 abcdef3 src/conflict.ts',
      '? untracked.txt',
    ].join('\n');

    const parsed = parsePorcelainV2Status(output);
    assert.equal(parsed.branchName, 'feat/conflict-check');
    assert.equal(parsed.workingTree.isClean, false);
    assert.equal(parsed.workingTree.stagedCount, 3);
    assert.equal(parsed.workingTree.unstagedCount, 2);
    assert.equal(parsed.workingTree.addedCount, 1);
    assert.equal(parsed.workingTree.deletedCount, 1);
    assert.equal(parsed.workingTree.modifiedCount, 1);
    assert.equal(parsed.workingTree.renamedCount, 1);
    assert.equal(parsed.workingTree.conflictedCount, 1);
    assert.equal(parsed.workingTree.untrackedCount, 1);
    assert.equal(parsed.workingTree.totalChangedCount, 6);

    const renamed = parsed.workingTree.files.find((f) => f.kind === 'renamed');
    assert.ok(renamed);
    assert.equal(renamed.path, 'src/new.ts');
    assert.equal(renamed.originalPath, 'src/old.ts');
  });

  it('parses NUL-delimited (-z) output with spaces in filenames', () => {
    const output = [
      '# branch.oid 1234567890abcdef',
      '# branch.head main',
      '1 M. N... 100644 100644 100644 abcdef1 abcdef2 docs/my file.md',
      '2 R. N... 100644 100644 100644 abcdef1 abcdef2 R100 docs/new name.md',
      'docs/old name.md',
      '? notes with spaces.txt',
      '',
    ].join('\0');

    const parsed = parsePorcelainV2Status(output);
    assert.equal(parsed.workingTree.totalChangedCount, 3);
    assert.equal(parsed.workingTree.files[0].path, 'docs/my file.md');
    assert.equal(parsed.workingTree.files[1].path, 'docs/new name.md');
    assert.equal(parsed.workingTree.files[1].originalPath, 'docs/old name.md');
    assert.equal(parsed.workingTree.files[2].path, 'notes with spaces.txt');
  });

  it('handles detached HEAD and unborn branches', () => {
    const detached = parsePorcelainV2Status(
      ['# branch.oid 998877665544332211', '# branch.head (detached)'].join('\n'),
    );
    assert.equal(detached.branchState, 'detached');
    assert.equal(detached.branchName, 'detached @ 9988776');
    assert.equal(detached.headCommitShort, '9988776');

    const unborn = parsePorcelainV2Status(
      ['# branch.oid (initial)', '# branch.head main'].join('\n'),
    );
    assert.equal(unborn.branchState, 'unborn');
    assert.equal(unborn.branchName, 'main');
    assert.equal(unborn.headCommitShort, null);
  });
});

describe('GitRepositoryDetector', () => {
  it('returns no-workspace when path is undefined', async () => {
    const detector = new GitRepositoryDetector();
    const state = await detector.detect(undefined);
    assert.equal(state.kind, 'no-workspace');
  });

  it('returns git-unavailable when git binary is missing', async () => {
    const missingExecutor: IGitExecutor = {
      async run() {
        return { exitCode: 127, stdout: '', stderr: 'spawn git ENOENT', notFound: true };
      },
    };
    const detector = new GitRepositoryDetector(missingExecutor);
    const state = await detector.detect('/tmp');
    assert.equal(state.kind, 'git-unavailable');
  });

  it('returns not-a-git-repo for a regular directory', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitguard-nonrepo-'));
    try {
      const detector = new GitRepositoryDetector();
      const state = await detector.detect(tempDir);
      assert.equal(state.kind, 'not-a-git-repo');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('detects unborn and committed real Git repositories with detailed files and recent commits', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitguard-repo-'));
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: tempDir });
      execFileSync('git', ['config', 'user.email', 'dev@gitguard.local'], { cwd: tempDir });
      execFileSync('git', ['config', 'user.name', 'GitGuard Test'], { cwd: tempDir });

      const detector = new GitRepositoryDetector();
      const unbornState = await detector.detect(tempDir);
      assert.equal(unbornState.kind, 'ready');
      assert.equal(unbornState.repository.branchState, 'unborn');
      assert.equal(unbornState.repository.branchName, 'main');
      assert.equal(unbornState.repository.workingTree.isClean, true);
      assert.equal(unbornState.repository.recentCommits.length, 0);

      fs.writeFileSync(path.join(tempDir, 'README.md'), '# Test\n', 'utf8');
      execFileSync('git', ['add', 'README.md'], { cwd: tempDir });
      execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: tempDir });

      fs.writeFileSync(path.join(tempDir, 'staged.txt'), 'hello\n', 'utf8');
      execFileSync('git', ['add', 'staged.txt'], { cwd: tempDir });
      fs.writeFileSync(path.join(tempDir, 'notes.txt'), 'untracked\n', 'utf8');

      const committedState = await detector.detect(tempDir);
      assert.equal(committedState.kind, 'ready');
      assert.equal(committedState.repository.branchState, 'branch');
      assert.equal(committedState.repository.branchName, 'main');
      assert.ok(committedState.repository.headCommitShort);
      assert.equal(committedState.repository.workingTree.isClean, false);
      assert.equal(committedState.repository.workingTree.stagedCount, 1);
      assert.equal(committedState.repository.workingTree.addedCount, 1);
      assert.equal(committedState.repository.workingTree.untrackedCount, 1);
      assert.equal(committedState.repository.remote.hasRemote, false);
      assert.equal(committedState.repository.recentCommits.length, 1);
      assert.equal(committedState.repository.recentCommits[0].subject, 'Initial commit');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('HTML utilities', () => {
  it('escapes HTML special characters and creates hex nonces', () => {
    assert.equal(
      escapeHtml('<script>"alert(\'xss\')" &</script>'),
      '&lt;script&gt;&quot;alert(&#39;xss&#39;)&quot; &amp;&lt;/script&gt;',
    );
    const nonce = createNonce();
    assert.match(nonce, /^[a-f0-9]{32}$/);
  });
});
