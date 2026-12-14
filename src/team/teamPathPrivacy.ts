import { createHmac } from 'node:crypto';
import * as path from 'node:path';
import { BranchState, FileChangeKind } from '../types/git';
import {
  ITeamBlindIndexKeyStore,
  TeamFileActivityInputItem,
  TeamFileChangeKind,
  TeamPathPrivacyMode,
} from '../types/team';

export const MAX_ACTIVITY_PATH_LENGTH = 512;
export const MAX_FILES_PER_ACTIVITY_SYNC = 200;
export const BACKEND_MAX_FILES_LIMIT = 500;

const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_REGEX = /^[A-Za-z]:/;
const BRANCH_NAME_ALLOWED_REGEX = /^[A-Za-z0-9._\/@()\-]{1,120}$/;

export type PathValidationResult =
  | { readonly ok: true; readonly normalizedPath: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Validates and normalizes a path strictly into a repository-relative POSIX file path.
 * Rejects absolute paths, Windows drive/UNC paths, parent-directory traversal,
 * paths escaping repositoryRoot, control characters, and oversized paths.
 */
export function normalizeRepoRelativePath(
  rawPath: string,
  repositoryRoot?: string,
): PathValidationResult {
  if (typeof rawPath !== 'string') {
    return { ok: false, reason: 'Path must be a string.' };
  }

  if (CONTROL_CHAR_REGEX.test(rawPath)) {
    return { ok: false, reason: 'Path contains control characters.' };
  }

  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'Path is empty.' };
  }

  if (trimmed.length > MAX_ACTIVITY_PATH_LENGTH) {
    return {
      ok: false,
      reason: `Path exceeds ${MAX_ACTIVITY_PATH_LENGTH} character limit.`,
    };
  }

  if (trimmed.startsWith('/') || trimmed.startsWith('~/')) {
    return { ok: false, reason: 'Absolute or home-relative paths are rejected.' };
  }

  if (WINDOWS_DRIVE_REGEX.test(trimmed) || trimmed.startsWith('\\\\')) {
    return { ok: false, reason: 'Windows drive and UNC paths are rejected.' };
  }

  const posixCandidate = trimmed.replace(/\\/g, '/');
  if (posixCandidate.startsWith('/') || posixCandidate.endsWith('/')) {
    return { ok: false, reason: 'Path must be a repo-relative file path without leading/trailing slash.' };
  }

  const segments = posixCandidate.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return { ok: false, reason: 'Path cannot contain empty, ".", or ".." segments.' };
  }

  // Never share internal .git directory metadata files.
  if (segments[0] === '.git') {
    return { ok: false, reason: 'Internal .git paths are excluded from activity publishing.' };
  }

  if (repositoryRoot) {
    const resolvedRoot = path.resolve(repositoryRoot);
    const resolvedTarget = path.resolve(resolvedRoot, posixCandidate);
    const relativeBack = path.relative(resolvedRoot, resolvedTarget);
    if (
      !relativeBack ||
      relativeBack === '..' ||
      relativeBack.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativeBack)
    ) {
      return { ok: false, reason: 'Path resolves outside repository root.' };
    }
  }

  return { ok: true, normalizedPath: posixCandidate };
}

/**
 * Computes a deterministic cryptographic HMAC-SHA256 blind-index identifier for a normalized
 * repository-relative POSIX path. Identical keys and paths produce identical identifiers.
 */
export function computeHmacPathIdentifier(secretKey: string, normalizedPosixPath: string): string {
  const keyTrimmed = secretKey.trim();
  if (keyTrimmed.length === 0) {
    throw new Error('HMAC secret key must be non-empty.');
  }
  const digest = createHmac('sha256', Buffer.from(keyTrimmed, 'utf8'))
    .update(normalizedPosixPath, 'utf8')
    .digest('hex');
  return `hmac:${digest}`;
}

export function mapGitChangeKindToTeamKind(kind: FileChangeKind): TeamFileChangeKind {
  switch (kind) {
    case 'modified':
    case 'added':
    case 'deleted':
    case 'renamed':
    case 'untracked':
    case 'conflicted':
      return kind;
    case 'copied':
      return 'added';
    case 'typechange':
      return 'modified';
  }
}

export function sanitizeTeamBranchName(
  branchName: string,
  branchState: BranchState,
  headCommitShort: string | null = null,
): string {
  if (branchState === 'detached') {
    const suffix =
      headCommitShort && /^[0-9a-f]{4,40}$/i.test(headCommitShort)
        ? `@${headCommitShort.slice(0, 7).toLowerCase()}`
        : '';
    return `detached${suffix}`;
  }

  const trimmed = branchName.trim().replace(/\s+/g, '-');
  if (!trimmed || trimmed.includes('..') || CONTROL_CHAR_REGEX.test(trimmed)) {
    return 'unknown';
  }
  if (BRANCH_NAME_ALLOWED_REGEX.test(trimmed)) {
    return trimmed;
  }
  const cleaned = trimmed.replace(/[^A-Za-z0-9._\/@()\-]/g, '-').slice(0, 120);
  return cleaned && !cleaned.includes('..') ? cleaned : 'unknown';
}

export function sanitizeOptionalBaseBranch(branchName: string | null): string | null {
  if (!branchName) {
    return null;
  }
  const trimmed = branchName.trim();
  if (
    !trimmed ||
    trimmed.includes('..') ||
    CONTROL_CHAR_REGEX.test(trimmed) ||
    !BRANCH_NAME_ALLOWED_REGEX.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

export interface RawActivityCandidate {
  readonly rawPath: string;
  readonly changeKind: TeamFileChangeKind;
  readonly scope: 'working_tree' | 'unpushed_commit';
}

export type PathPrivacyTransformResult =
  | {
      readonly ok: true;
      readonly items: readonly TeamFileActivityInputItem[];
      readonly rejectedCount: number;
      readonly truncatedCount: number;
    }
  | {
      readonly ok: false;
      readonly reason: 'hmac-key-missing';
      readonly message: string;
    };

/**
 * Converts validated candidate file changes into server-compatible TeamFileActivityInputItem entries.
 * Never falls back from HMAC mode to plaintext paths if an HMAC key is unavailable.
 */
export async function buildPrivateFileActivityItems(options: {
  readonly workspaceId: string;
  readonly workspaceRequiresHmac: boolean;
  readonly consentPrivacyMode: TeamPathPrivacyMode;
  readonly candidates: readonly RawActivityCandidate[];
  readonly repositoryRoot?: string;
  readonly maxFiles?: number;
  readonly blindIndexKeyStore: ITeamBlindIndexKeyStore;
}): Promise<PathPrivacyTransformResult> {
  const effectiveMode: TeamPathPrivacyMode = options.workspaceRequiresHmac
    ? 'hmac-blind-index'
    : options.consentPrivacyMode;

  let hmacKey: string | undefined;
  if (effectiveMode === 'hmac-blind-index') {
    hmacKey = await options.blindIndexKeyStore.getWorkspacePathKey(options.workspaceId);
    if (!hmacKey || hmacKey.trim().length === 0) {
      return {
        ok: false,
        reason: 'hmac-key-missing',
        message:
          'HMAC blind-index mode is unavailable because no workspace HMAC key is provisioned in SecretStorage (automatic E2E key distribution is not yet implemented). Refusing to fall back to plaintext paths.',
      };
    }
  }

  const maxFiles = Math.min(
    BACKEND_MAX_FILES_LIMIT,
    Math.max(1, options.maxFiles ?? MAX_FILES_PER_ACTIVITY_SYNC),
  );

  let rejectedCount = 0;
  const deduped = new Map<string, TeamFileActivityInputItem>();

  for (const candidate of options.candidates) {
    const validation = normalizeRepoRelativePath(candidate.rawPath, options.repositoryRoot);
    if (!validation.ok) {
      rejectedCount += 1;
      continue;
    }

    const isHashed = effectiveMode === 'hmac-blind-index';
    const pathKey = isHashed
      ? computeHmacPathIdentifier(hmacKey!, validation.normalizedPath)
      : validation.normalizedPath;

    const dedupeKey = `${pathKey}::${candidate.scope}`;
    if (!deduped.has(dedupeKey)) {
      deduped.set(dedupeKey, {
        pathKey,
        isHashed,
        changeKind: candidate.changeKind,
        scope: candidate.scope,
      });
    }
  }

  const allItems = Array.from(deduped.values());
  const truncatedCount = Math.max(0, allItems.length - maxFiles);
  const items = truncatedCount > 0 ? allItems.slice(0, maxFiles) : allItems;

  return {
    ok: true,
    items,
    rejectedCount,
    truncatedCount,
  };
}
