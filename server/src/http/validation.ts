import { WorkspaceRole } from '../repositories/types';

export class ValidationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CLIENT_INSTANCE_REGEX = /^[A-Za-z0-9._:-]{4,128}$/;
const REPO_CANONICAL_REGEX = /^(github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+|repo:[a-f0-9]{64})$/;
const BRANCH_NAME_REGEX = /^[A-Za-z0-9._\/-]{1,120}$/;

const FORBIDDEN_SOURCE_KEYS = new Set([
  'sourcecode',
  'filecontent',
  'filecontents',
  'content',
  'contents',
  'diff',
  'hunk',
  'hunks',
  'patch',
]);

/**
 * Rejects payloads containing forbidden source-code or diff-content properties.
 */
export function assertNoSourceCodeFields(obj: Record<string, unknown>): void {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_SOURCE_KEYS.has(key.toLowerCase())) {
      throw new ValidationError(
        `Field "${key}" is prohibited: GuitGuardX never accepts source code, file contents, or diffs.`,
      );
    }
  }
}

export function requirePlainObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError('Request body must be a JSON object.');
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

  let defaultTargetBranch = 'main';
  if (obj.defaultTargetBranch !== undefined) {
    defaultTargetBranch = requireNonEmptyString(
      obj.defaultTargetBranch,
      'defaultTargetBranch',
      1,
      120,
    );
    if (!BRANCH_NAME_REGEX.test(defaultTargetBranch) || defaultTargetBranch.includes('..')) {
      throw new ValidationError('defaultTargetBranch contains invalid characters.');
    }
  }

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
