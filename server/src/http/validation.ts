import {
  ActivityScope,
  BranchState,
  FileActivityInputItem,
  FileChangeKind,
  PresenceStatus,
  WorkspaceRole,
} from '../repositories/types';

export class ValidationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CLIENT_INSTANCE_REGEX = /^[A-Za-z0-9._:-]{4,128}$/;
const REPO_CANONICAL_REGEX = /^(github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+|repo:[a-f0-9]{64})$/;
const BRANCH_NAME_REGEX = /^[A-Za-z0-9._\/@()\-]{1,120}$/;
const SHORT_SHA_REGEX = /^[0-9a-f]{4,40}$/i;
const HASHED_PATH_REGEX = /^(hmac:)?[0-9a-f]{32,128}$/i;
const WINDOWS_DRIVE_REGEX = /^[A-Za-z]:/;
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;

const MAX_FILES_PER_SYNC = 500;
const MAX_PATH_KEY_LENGTH = 512;

const ALLOWED_BRANCH_STATES = new Set<BranchState>(['branch', 'detached', 'unborn']);
const ALLOWED_PRESENCE_STATUSES = new Set<PresenceStatus>(['online', 'idle', 'offline']);
const ALLOWED_CHANGE_KINDS = new Set<FileChangeKind>([
  'modified',
  'added',
  'deleted',
  'renamed',
  'untracked',
  'conflicted',
]);
const ALLOWED_SCOPES = new Set<ActivityScope>(['working_tree', 'unpushed_commit']);

const FORBIDDEN_SOURCE_KEYS = new Set([
  'sourcecode',
  'filecontent',
  'filecontents',
  'filedata',
  'content',
  'contents',
  'diff',
  'rawdiff',
  'hunk',
  'hunks',
  'patch',
  'keystrokes',
]);

/**
 * Rejects payloads containing forbidden source-code, diff-content, or keystroke properties.
 */
export function assertNoSourceCodeFields(obj: Record<string, unknown>): void {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_SOURCE_KEYS.has(key.toLowerCase())) {
      throw new ValidationError(
        `Field "${key}" is prohibited: GuitGuardX never accepts source code, file contents, diffs, or keystrokes.`,
      );
    }
  }
}

export function requirePlainObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError('Payload must be a JSON object.');
  }
  const record = value as Record<string, unknown>;
  assertNoSourceCodeFields(record);
  return record;
}

export function requireUuid(value: string, fieldName: string): string {
  if (!UUID_REGEX.test(value)) {
    throw new ValidationError(`${fieldName} must be a valid UUID.`);
  }
  return value;
}

export function requireNonEmptyString(
  value: unknown,
  fieldName: string,
  minLen: number,
  maxLen: number,
): string {
  if (typeof value !== 'string') {
    throw new ValidationError(`${fieldName} must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen) {
    throw new ValidationError(`${fieldName} must be between ${minLen} and ${maxLen} characters.`);
  }
  return trimmed;
}

function validateBranchName(value: unknown, fieldName: string): string {
  const branch = requireNonEmptyString(value, fieldName, 1, 120);
  if (
    !BRANCH_NAME_REGEX.test(branch) ||
    branch.includes('..') ||
    CONTROL_CHAR_REGEX.test(branch)
  ) {
    throw new ValidationError(`${fieldName} contains invalid characters.`);
  }
  return branch;
}

export function validateRepoRelativePathKey(rawPathKey: unknown, isHashed: boolean): string {
  if (typeof rawPathKey !== 'string') {
    throw new ValidationError('pathKey must be a string.');
  }
  const pathKey = rawPathKey.trim();
  if (pathKey.length === 0 || pathKey.length > MAX_PATH_KEY_LENGTH) {
    throw new ValidationError(`pathKey must be between 1 and ${MAX_PATH_KEY_LENGTH} characters.`);
  }
  if (CONTROL_CHAR_REGEX.test(pathKey)) {
    throw new ValidationError('pathKey contains invalid control characters.');
  }

  if (isHashed) {
    if (!HASHED_PATH_REGEX.test(pathKey)) {
      throw new ValidationError('Hashed pathKey must be a valid hex HMAC digest.');
    }
    return pathKey.toLowerCase();
  }

  if (pathKey.startsWith('/') || WINDOWS_DRIVE_REGEX.test(pathKey) || pathKey.includes('\\')) {
    throw new ValidationError(
      'pathKey must be a repository-relative POSIX path (absolute paths and backslashes are rejected).',
    );
  }
  if (pathKey.endsWith('/')) {
    throw new ValidationError('pathKey must refer to a file, not a trailing slash directory.');
  }

  const segments = pathKey.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new ValidationError('pathKey cannot contain empty, ".", or ".." path segments.');
  }

  return pathKey;
}

export function validateGithubExchangePayload(body: unknown): {
  readonly githubToken: string;
  readonly clientInstanceId: string;
} {
  const obj = requirePlainObject(body);
  const githubToken = requireNonEmptyString(obj.githubToken, 'githubToken', 10, 512);
  const clientInstanceId = requireNonEmptyString(
    obj.clientInstanceId,
    'clientInstanceId',
    4,
    128,
  );
  if (!CLIENT_INSTANCE_REGEX.test(clientInstanceId)) {
    throw new ValidationError('clientInstanceId contains invalid characters.');
  }
  return { githubToken, clientInstanceId };
}

export function validateCreateWorkspacePayload(body: unknown): {
  readonly name: string;
  readonly repoCanonicalId: string;
  readonly defaultTargetBranch: string;
  readonly hashFilePaths: boolean;
} {
  const obj = requirePlainObject(body);
  const name = requireNonEmptyString(obj.name, 'name', 2, 80);
  const repoCanonicalId = requireNonEmptyString(obj.repoCanonicalId, 'repoCanonicalId', 5, 200);
  if (!REPO_CANONICAL_REGEX.test(repoCanonicalId) || repoCanonicalId.includes('..')) {
    throw new ValidationError(
      'repoCanonicalId must be "github.com/<owner>/<repo>" or "repo:<64-hex-sha256>".',
    );
  }

  const defaultTargetBranch =
    obj.defaultTargetBranch !== undefined
      ? validateBranchName(obj.defaultTargetBranch, 'defaultTargetBranch')
      : 'main';

  let hashFilePaths = false;
  if (obj.hashFilePaths !== undefined) {
    if (typeof obj.hashFilePaths !== 'boolean') {
      throw new ValidationError('hashFilePaths must be a boolean.');
    }
    hashFilePaths = obj.hashFilePaths;
  }

  return { name, repoCanonicalId, defaultTargetBranch, hashFilePaths };
}

export function validateCreateInvitePayload(body: unknown): {
  readonly expiresInMinutes: number;
  readonly maxUses: number;
} {
  const obj = body === undefined ? {} : requirePlainObject(body);

  let expiresInMinutes = 1440;
  if (obj.expiresInMinutes !== undefined) {
    if (
      typeof obj.expiresInMinutes !== 'number' ||
      !Number.isInteger(obj.expiresInMinutes) ||
      obj.expiresInMinutes < 1 ||
      obj.expiresInMinutes > 10080
    ) {
      throw new ValidationError('expiresInMinutes must be an integer between 1 and 10080.');
    }
    expiresInMinutes = obj.expiresInMinutes;
  }

  let maxUses = 1;
  if (obj.maxUses !== undefined) {
    if (
      typeof obj.maxUses !== 'number' ||
      !Number.isInteger(obj.maxUses) ||
      obj.maxUses < 1 ||
      obj.maxUses > 100
    ) {
      throw new ValidationError('maxUses must be an integer between 1 and 100.');
    }
    maxUses = obj.maxUses;
  }

  return { expiresInMinutes, maxUses };
}

export function validateJoinWorkspacePayload(body: unknown): {
  readonly inviteCode: string;
  readonly expectedRepoCanonicalId?: string;
} {
  const obj = requirePlainObject(body);
  const inviteCode = requireNonEmptyString(obj.inviteCode, 'inviteCode', 12, 200);

  let expectedRepoCanonicalId: string | undefined;
  if (obj.expectedRepoCanonicalId !== undefined) {
    expectedRepoCanonicalId = requireNonEmptyString(
      obj.expectedRepoCanonicalId,
      'expectedRepoCanonicalId',
      5,
      200,
    );
    if (
      !REPO_CANONICAL_REGEX.test(expectedRepoCanonicalId) ||
      expectedRepoCanonicalId.includes('..')
    ) {
      throw new ValidationError('expectedRepoCanonicalId format is invalid.');
    }
  }

  return { inviteCode, expectedRepoCanonicalId };
}

export function validateSharingPausedPayload(body: unknown): { readonly sharingPaused: boolean } {
  const obj = requirePlainObject(body);
  if (typeof obj.sharingPaused !== 'boolean') {
    throw new ValidationError('sharingPaused must be a boolean.');
  }
  return { sharingPaused: obj.sharingPaused };
}

export function validateUpdateRolePayload(body: unknown): { readonly role: WorkspaceRole } {
  const obj = requirePlainObject(body);
  if (obj.role !== 'admin' && obj.role !== 'member') {
    throw new ValidationError('role must be either "admin" or "member".');
  }
  return { role: obj.role };
}

export interface ValidatedPresencePayload {
  readonly branchName: string;
  readonly branchState: BranchState;
  readonly baseBranch: string | null;
  readonly headCommitShort: string | null;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly status: PresenceStatus;
}

export function validatePresenceUpdatePayload(body: unknown): ValidatedPresencePayload {
  const obj = requirePlainObject(body);
  const branchName = validateBranchName(obj.branchName, 'branchName');

  if (typeof obj.branchState !== 'string' || !ALLOWED_BRANCH_STATES.has(obj.branchState as BranchState)) {
    throw new ValidationError('branchState must be branch, detached, or unborn.');
  }
  const branchState = obj.branchState as BranchState;

  let baseBranch: string | null = null;
  if (obj.baseBranch !== undefined && obj.baseBranch !== null) {
    baseBranch = validateBranchName(obj.baseBranch, 'baseBranch');
  }

  let headCommitShort: string | null = null;
  if (obj.headCommitShort !== undefined && obj.headCommitShort !== null) {
    const sha = requireNonEmptyString(obj.headCommitShort, 'headCommitShort', 4, 40);
    if (!SHORT_SHA_REGEX.test(sha)) {
      throw new ValidationError('headCommitShort must be a hexadecimal commit SHA.');
    }
    headCommitShort = sha.slice(0, 7).toLowerCase();
  }

  const parseCount = (val: unknown, name: string): number => {
    if (val === undefined) {
      return 0;
    }
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > 100_000) {
      throw new ValidationError(`${name} must be a non-negative integer.`);
    }
    return val;
  };

  const aheadCount = parseCount(obj.aheadCount, 'aheadCount');
  const behindCount = parseCount(obj.behindCount, 'behindCount');

  let status: PresenceStatus = 'online';
  if (obj.status !== undefined) {
    if (
      typeof obj.status !== 'string' ||
      !ALLOWED_PRESENCE_STATUSES.has(obj.status as PresenceStatus)
    ) {
      throw new ValidationError('status must be online, idle, or offline.');
    }
    status = obj.status as PresenceStatus;
  }

  return {
    branchName,
    branchState,
    baseBranch,
    headCommitShort,
    aheadCount,
    behindCount,
    status,
  };
}

export interface ValidatedFileActivitySyncPayload {
  readonly branchName: string;
  readonly files: readonly FileActivityInputItem[];
}

export function validateFileActivitySyncPayload(body: unknown): ValidatedFileActivitySyncPayload {
  const obj = requirePlainObject(body);
  const branchName = validateBranchName(obj.branchName, 'branchName');

  if (!Array.isArray(obj.files)) {
    throw new ValidationError('files must be an array.');
  }
  if (obj.files.length > MAX_FILES_PER_SYNC) {
    throw new ValidationError(`files cannot exceed ${MAX_FILES_PER_SYNC} entries per update.`);
  }

  const deduped = new Map<string, FileActivityInputItem>();
  for (const rawEntry of obj.files) {
    const entry = requirePlainObject(rawEntry);
    if (typeof entry.isHashed !== 'boolean') {
      throw new ValidationError('Each file entry must specify boolean isHashed.');
    }
    const pathKey = validateRepoRelativePathKey(entry.pathKey, entry.isHashed);

    if (
      typeof entry.changeKind !== 'string' ||
      !ALLOWED_CHANGE_KINDS.has(entry.changeKind as FileChangeKind)
    ) {
      throw new ValidationError('Invalid file changeKind.');
    }
    if (typeof entry.scope !== 'string' || !ALLOWED_SCOPES.has(entry.scope as ActivityScope)) {
      throw new ValidationError('File scope must be working_tree or unpushed_commit.');
    }

    const item: FileActivityInputItem = {
      pathKey,
      isHashed: entry.isHashed,
      changeKind: entry.changeKind as FileChangeKind,
      scope: entry.scope as ActivityScope,
    };
    deduped.set(`${item.pathKey}::${item.scope}`, item);
  }

  return {
    branchName,
    files: Array.from(deduped.values()),
  };
}

export type ValidatedWsClientMessage =
  | { readonly type: 'presence_update'; readonly payload: ValidatedPresencePayload }
  | { readonly type: 'file_activity_sync'; readonly payload: ValidatedFileActivitySyncPayload }
  | { readonly type: 'heartbeat' }
  | { readonly type: 'activity_clear' };

export function validateWsClientMessage(raw: unknown): ValidatedWsClientMessage {
  const obj = requirePlainObject(raw);
  if (typeof obj.type !== 'string') {
    throw new ValidationError('WebSocket message must include a string type.');
  }

  switch (obj.type) {
    case 'presence_update':
      return {
        type: 'presence_update',
        payload: validatePresenceUpdatePayload(obj.payload),
      };
    case 'file_activity_sync':
      return {
        type: 'file_activity_sync',
        payload: validateFileActivitySyncPayload(obj.payload),
      };
    case 'heartbeat':
      if (obj.payload !== undefined) {
        requirePlainObject(obj.payload);
      }
      return { type: 'heartbeat' };
    case 'activity_clear':
      return { type: 'activity_clear' };
    default:
      throw new ValidationError(`Unsupported WebSocket message type "${obj.type}".`);
  }
}
