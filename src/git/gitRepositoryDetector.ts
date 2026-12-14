import * as path from 'node:path';
import { IGitExecutor, NodeGitExecutor } from './gitExecutor';
import {
  BranchState,
  CommitEntry,
  FetchStatus,
  FileChangeKind,
  RemoteSummary,
  RepositorySnapshot,
  WorkingTreeFileChange,
  WorkingTreeSummary,
  WorkspaceGitState,
} from '../types/git';

export interface ParsedPorcelainStatus {
  readonly branchName: string;
  readonly branchState: BranchState;
  readonly headCommitShort: string | null;
  readonly upstreamName: string | null;
  readonly aheadCount: number | null;
  readonly behindCount: number | null;
  readonly workingTree: WorkingTreeSummary;
}

export type FetchMode = 'none' | 'if-due' | 'force';

export interface DetectOptions {
  readonly fetchMode?: FetchMode;
  readonly fetchIntervalMs?: number;
  readonly fetchTimeoutMs?: number;
}

const LOG_FORMAT = '%H%x1f%h%x1f%s%x1f%an%x1f%aI%x1e';
const DEFAULT_FETCH_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const MAX_COMMITS_TO_LIST = 10;
const MAX_RECENT_COMMITS = 6;

const ORDINARY_ENTRY_REGEX = /^1 ([A-Z.?]{2}) \S+ \d+ \d+ \d+ \S+ \S+ (.+)$/;
const RENAMED_ENTRY_REGEX = /^2 ([A-Z.?]{2}) \S+ \d+ \d+ \d+ \S+ \S+ \S+ (.+)$/;
const UNMERGED_ENTRY_REGEX = /^u ([A-Z.?]{2}) \S+ \d+ \d+ \d+ \d+ \S+ \S+ \S+ (.+)$/;

function classifyChangeKind(indexStatus: string, worktreeStatus: string): FileChangeKind {
  const codes = `${indexStatus}${worktreeStatus}`;
  if (codes.includes('R')) {
    return 'renamed';
  }
  if (codes.includes('C')) {
    return 'copied';
  }
  if (codes.includes('A')) {
    return 'added';
  }
  if (codes.includes('D')) {
    return 'deleted';
  }
  if (codes.includes('T')) {
    return 'typechange';
  }
  return 'modified';
}

function extractFallbackEntry(line: string, expectedPrefixTokens: number): {
  readonly xy: string;
  readonly pathPart: string;
} {
  const xy = line.slice(2, 4);
  const parts = line.split(' ');
  const pathPart =
    parts.length > expectedPrefixTokens
      ? parts.slice(expectedPrefixTokens).join(' ')
      : parts[parts.length - 1] ?? '';
  return { xy, pathPart };
}

/**
 * Parses output of `git status --porcelain=v2 --branch` (supports both `-z` NUL-delimited and newline-delimited).
 */
export function parsePorcelainV2Status(rawOutput: string): ParsedPorcelainStatus {
  const isNulDelimited = rawOutput.includes('\0');
  const tokens = isNulDelimited ? rawOutput.split('\0') : rawOutput.split(/\r?\n/);

  let branchOid: string | null = null;
  let branchHead: string | null = null;
  let upstreamName: string | null = null;
  let aheadCount: number | null = null;
  let behindCount: number | null = null;

  let stagedCount = 0;
  let unstagedCount = 0;
  let modifiedCount = 0;
  let addedCount = 0;
  let deletedCount = 0;
  let renamedCount = 0;
  let untrackedCount = 0;
  let conflictedCount = 0;
  const files: WorkingTreeFileChange[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const line = tokens[i];
    if (!line) {
      continue;
    }

    if (line.startsWith('# branch.oid ')) {
      branchOid = line.slice('# branch.oid '.length).trim();
    } else if (line.startsWith('# branch.head ')) {
      branchHead = line.slice('# branch.head '.length).trim();
    } else if (line.startsWith('# branch.upstream ')) {
      upstreamName = line.slice('# branch.upstream '.length).trim();
    } else if (line.startsWith('# branch.ab ')) {
      const match = /^\+(\d+)\s+-(\d+)$/.exec(line.slice('# branch.ab '.length).trim());
      if (match) {
        aheadCount = Number.parseInt(match[1], 10);
        behindCount = Number.parseInt(match[2], 10);
      }
    } else if (line.startsWith('1 ')) {
      const match = ORDINARY_ENTRY_REGEX.exec(line);
      const { xy, pathPart } = match
        ? { xy: match[1], pathPart: match[2] }
        : extractFallbackEntry(line, 8);

      const indexStatus = xy[0] ?? '.';
      const worktreeStatus = xy[1] ?? '.';
      const staged = indexStatus !== '.';
      const unstaged = worktreeStatus !== '.';
      const kind = classifyChangeKind(indexStatus, worktreeStatus);

      if (staged) {
        stagedCount += 1;
      }
      if (unstaged) {
        unstagedCount += 1;
      }
      if (kind === 'added') {
        addedCount += 1;
      } else if (kind === 'deleted') {
        deletedCount += 1;
      } else if (kind === 'renamed') {
        renamedCount += 1;
      } else if (kind === 'modified') {
        modifiedCount += 1;
      }

      files.push({
        path: pathPart,
        indexStatus,
        worktreeStatus,
        staged,
        unstaged,
        untracked: false,
        conflicted: false,
        kind,
      });
    } else if (line.startsWith('2 ')) {
      const match = RENAMED_ENTRY_REGEX.exec(line);
      const { xy, pathPart } = match
        ? { xy: match[1], pathPart: match[2] }
        : extractFallbackEntry(line, 9);

      let newPath = pathPart;
      let originalPath: string | undefined;

      if (isNulDelimited) {
        const nextToken = tokens[i + 1];
        if (nextToken !== undefined) {
          originalPath = nextToken;
          i += 1;
        }
      } else if (pathPart.includes('\t')) {
        const tabIndex = pathPart.indexOf('\t');
        newPath = pathPart.slice(0, tabIndex);
        originalPath = pathPart.slice(tabIndex + 1);
      }

      const indexStatus = xy[0] ?? '.';
      const worktreeStatus = xy[1] ?? '.';
      const staged = indexStatus !== '.';
      const unstaged = worktreeStatus !== '.';
      const kind = classifyChangeKind(indexStatus, worktreeStatus);

      if (staged) {
        stagedCount += 1;
      }
      if (unstaged) {
        unstagedCount += 1;
      }
      if (kind === 'renamed') {
        renamedCount += 1;
      }

      files.push({
        path: newPath,
        originalPath,
        indexStatus,
        worktreeStatus,
        staged,
        unstaged,
        untracked: false,
        conflicted: false,
        kind,
      });
    } else if (line.startsWith('u ')) {
      const match = UNMERGED_ENTRY_REGEX.exec(line);
      const { xy, pathPart } = match
        ? { xy: match[1], pathPart: match[2] }
        : extractFallbackEntry(line, 10);

      conflictedCount += 1;
      files.push({
        path: pathPart,
        indexStatus: xy[0] ?? 'U',
        worktreeStatus: xy[1] ?? 'U',
        staged: false,
        unstaged: true,
        untracked: false,
        conflicted: true,
        kind: 'conflicted',
      });
    } else if (line.startsWith('? ')) {
      const filePath = line.slice(2);
      untrackedCount += 1;
      files.push({
        path: filePath,
        indexStatus: '?',
        worktreeStatus: '?',
        staged: false,
        unstaged: false,
        untracked: true,
        conflicted: false,
        kind: 'untracked',
      });
    }
  }

  let branchState: BranchState = 'branch';
  let branchName = branchHead ?? 'unknown';
  let headCommitShort: string | null = null;

  if (branchOid && branchOid !== '(initial)') {
    headCommitShort = branchOid.slice(0, 7);
  }

  if (branchOid === '(initial)') {
    branchState = 'unborn';
    if (!branchHead || branchHead === '(detached)') {
      branchName = 'unborn';
    }
  } else if (branchHead === '(detached)') {
    branchState = 'detached';
    branchName = headCommitShort ? `detached @ ${headCommitShort}` : 'detached HEAD';
  }

  const totalChangedCount = files.length;

  return {
    branchName,
    branchState,
    headCommitShort,
    upstreamName,
    aheadCount,
    behindCount,
    workingTree: {
      isClean: totalChangedCount === 0,
      stagedCount,
      unstagedCount,
      modifiedCount,
      addedCount,
      deletedCount,
      renamedCount,
      untrackedCount,
      conflictedCount,
      totalChangedCount,
      files,
    },
  };
}

/**
 * Parses `git log --format=%H%x1f%h%x1f%s%x1f%an%x1f%aI%x1e` output into structured entries.
 */
export function parseGitLogOutput(rawOutput: string): CommitEntry[] {
  const entries: CommitEntry[] = [];
  const records = rawOutput.split('\x1e');

  for (const rawRecord of records) {
    const record = rawRecord.replace(/^[\r\n]+|[\r\n]+$/g, '');
    if (!record) {
      continue;
    }

    const parts = record.split('\x1f');
    if (parts.length < 5) {
      continue;
    }

    entries.push({
      hash: parts[0],
      shortHash: parts[1],
      subject: parts[2],
      authorName: parts[3],
      authoredAtIso: parts[4],
    });
  }

  return entries;
}

/**
 * Detects Git repository metadata, detailed working-tree changes, commits, and safe remote status.
 */
export class GitRepositoryDetector {
  private readonly fetchHistoryByRepo = new Map<string, FetchStatus>();
  private readonly lastFetchAttemptMsByRepo = new Map<string, number>();

  public constructor(private readonly executor: IGitExecutor = new NodeGitExecutor()) {}

  public async detect(
    workspaceFolderPath: string | undefined,
    options: DetectOptions = {},
  ): Promise<WorkspaceGitState> {
    if (!workspaceFolderPath) {
      return {
        kind: 'no-workspace',
        message: 'Open a folder or Git repository in Antigravity IDE to activate GuitGuardX.',
      };
    }

    const topLevelResult = await this.executor.run(
      ['rev-parse', '--show-toplevel'],
      workspaceFolderPath,
    );

    if (topLevelResult.notFound) {
      return {
        kind: 'git-unavailable',
        message: 'Git CLI was not found on PATH. Install Git and reload the window.',
      };
    }

    if (topLevelResult.exitCode !== 0) {
      const stderrLower = topLevelResult.stderr.toLowerCase();
      if (stderrLower.includes('not a git repository')) {
        return {
          kind: 'not-a-git-repo',
          workspaceFolderPath,
          message: 'The active workspace folder is not a Git repository.',
        };
      }

      return {
        kind: 'error',
        workspaceFolderPath,
        message: topLevelResult.stderr.trim() || 'Unable to inspect Git repository.',
      };
    }

    const repositoryRoot = topLevelResult.stdout.trim();
    if (!repositoryRoot) {
      return {
        kind: 'error',
        workspaceFolderPath,
        message: 'Git returned an empty repository root path.',
      };
    }

    const remotes = await this.listRemotes(repositoryRoot);
    const hasRemote = remotes.length > 0;

    const initialStatusResult = await this.executor.run(
      ['status', '--porcelain=v2', '--branch', '-z'],
      repositoryRoot,
    );

    if (initialStatusResult.notFound) {
      return {
        kind: 'git-unavailable',
        message: 'Git CLI was not found on PATH.',
      };
    }

    if (initialStatusResult.exitCode !== 0) {
      return {
        kind: 'error',
        workspaceFolderPath,
        message: initialStatusResult.stderr.trim() || 'Failed to read Git repository status.',
      };
    }

    let parsed = parsePorcelainV2Status(initialStatusResult.stdout);
    const remoteName = await this.resolveRemoteName(repositoryRoot, parsed.branchName, remotes);

    const fetchStatus = await this.maybeFetchRemote(
      repositoryRoot,
      hasRemote,
      remoteName,
      options,
    );

    if (fetchStatus.state === 'succeeded' && options.fetchMode && options.fetchMode !== 'none') {
      const postFetchStatus = await this.executor.run(
        ['status', '--porcelain=v2', '--branch', '-z'],
        repositoryRoot,
      );
      if (postFetchStatus.exitCode === 0) {
        parsed = parsePorcelainV2Status(postFetchStatus.stdout);
      }
    }

    const [outgoingCommits, incomingCommits, recentCommits] = await Promise.all([
      parsed.upstreamName && (parsed.aheadCount ?? 0) > 0
        ? this.readCommitLog(repositoryRoot, '@{upstream}..HEAD', MAX_COMMITS_TO_LIST)
        : Promise.resolve([]),
      parsed.upstreamName && (parsed.behindCount ?? 0) > 0
        ? this.readCommitLog(repositoryRoot, 'HEAD..@{upstream}', MAX_COMMITS_TO_LIST)
        : Promise.resolve([]),
      parsed.branchState !== 'unborn'
        ? this.readCommitLog(repositoryRoot, 'HEAD', MAX_RECENT_COMMITS)
        : Promise.resolve([]),
    ]);

    const remote: RemoteSummary = {
      hasRemote,
      remoteName,
      upstreamName: parsed.upstreamName,
      aheadCount: parsed.aheadCount,
      behindCount: parsed.behindCount,
      outgoingCommits,
      incomingCommits,
      fetchStatus,
    };

    const repository: RepositorySnapshot = {
      repositoryName: path.basename(repositoryRoot) || repositoryRoot,
      repositoryRoot,
      workspaceFolderPath,
      branchName: parsed.branchName,
      branchState: parsed.branchState,
      headCommitShort: parsed.headCommitShort,
      workingTree: parsed.workingTree,
      remote,
      recentCommits,
      detectedAtIso: new Date().toISOString(),
    };

    return {
      kind: 'ready',
      repository,
    };
  }

  private async listRemotes(repositoryRoot: string): Promise<string[]> {
    const result = await this.executor.run(['remote'], repositoryRoot);
    if (result.exitCode !== 0) {
      return [];
    }
    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  private async resolveRemoteName(
    repositoryRoot: string,
    branchName: string,
    remotes: readonly string[],
  ): Promise<string | null> {
    if (remotes.length === 0) {
      return null;
    }

    if (branchName && !branchName.startsWith('detached')) {
      const configResult = await this.executor.run(
        ['config', '--get', `branch.${branchName}.remote`],
        repositoryRoot,
      );
      if (configResult.exitCode === 0) {
        const configured = configResult.stdout.trim();
        if (configured) {
          return configured;
        }
      }
    }

    return remotes.includes('origin') ? 'origin' : remotes[0] ?? null;
  }

  private async maybeFetchRemote(
    repositoryRoot: string,
    hasRemote: boolean,
    remoteName: string | null,
    options: DetectOptions,
  ): Promise<FetchStatus> {
    const previous = this.fetchHistoryByRepo.get(repositoryRoot) ?? {
      state: 'idle' as const,
      lastAttemptIso: null,
      lastSuccessIso: null,
      errorMessage: null,
    };

    const mode = options.fetchMode ?? 'none';
    if (!hasRemote || !remoteName) {
      return {
        ...previous,
        state: mode === 'force' ? 'skipped' : previous.state,
        errorMessage: null,
      };
    }

    if (mode === 'none') {
      return previous;
    }

    const nowMs = Date.now();
    const fetchIntervalMs = options.fetchIntervalMs ?? DEFAULT_FETCH_INTERVAL_MS;
    const lastAttemptMs = this.lastFetchAttemptMsByRepo.get(repositoryRoot) ?? 0;

    if (mode === 'if-due' && nowMs - lastAttemptMs < fetchIntervalMs) {
      return previous;
    }

    this.lastFetchAttemptMsByRepo.set(repositoryRoot, nowMs);
    const attemptIso = new Date(nowMs).toISOString();
    const timeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;

    const fetchResult = await this.executor.run(
      ['fetch', remoteName, '--prune', '--no-tags', '--quiet'],
      repositoryRoot,
      { timeoutMs },
    );

    if (fetchResult.exitCode === 0) {
      const succeeded: FetchStatus = {
        state: 'succeeded',
        lastAttemptIso: attemptIso,
        lastSuccessIso: attemptIso,
        errorMessage: null,
      };
      this.fetchHistoryByRepo.set(repositoryRoot, succeeded);
      return succeeded;
    }

    const failed: FetchStatus = {
      state: 'failed',
      lastAttemptIso: attemptIso,
      lastSuccessIso: previous.lastSuccessIso,
      errorMessage:
        fetchResult.stderr.trim() || 'Remote fetch failed (offline or remote unreachable).',
    };
    this.fetchHistoryByRepo.set(repositoryRoot, failed);
    return failed;
  }

  private async readCommitLog(
    repositoryRoot: string,
    revisionRange: string,
    maxCount: number,
  ): Promise<CommitEntry[]> {
    const result = await this.executor.run(
      ['log', '-n', String(maxCount), `--format=${LOG_FORMAT}`, revisionRange],
      repositoryRoot,
    );

    if (result.exitCode !== 0) {
      return [];
    }

    return parseGitLogOutput(result.stdout);
  }
}
