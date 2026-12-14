import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const SESSION_PREFIX = 'ggx_sess_';
const INVITE_PREFIX = 'ggx_inv_';

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Generates a high-entropy single/bounded-use workspace invite code.
 * Only its SHA-256 hash should ever be persisted.
 */
export function generateInviteSecret(): { readonly rawInviteCode: string; readonly tokenHash: string } {
  const randomPart = randomBytes(24).toString('base64url');
  const rawInviteCode = `${INVITE_PREFIX}${randomPart}`;
  return {
    rawInviteCode,
    tokenHash: sha256Hex(rawInviteCode),
  };
}

/**
 * Generates a short-lived HMAC-SHA256 signed session token and its storage hash.
 */
export function generateSessionToken(signingSecret: string): {
  readonly rawToken: string;
  readonly tokenHash: string;
} {
  const payload = randomBytes(24).toString('base64url');
  const signature = createHmac('sha256', signingSecret).update(payload, 'utf8').digest('base64url');
  const rawToken = `${SESSION_PREFIX}${payload}.${signature}`;
  return {
    rawToken,
    tokenHash: sha256Hex(rawToken),
  };
}

/**
 * Validates the format and HMAC signature of a session token using constant-time comparison.
 */
export function verifySessionTokenSignature(rawToken: string, signingSecret: string): boolean {
  if (!rawToken.startsWith(SESSION_PREFIX)) {
    return false;
  }

  const body = rawToken.slice(SESSION_PREFIX.length);
  const dotIndex = body.indexOf('.');
  if (dotIndex <= 0 || dotIndex === body.length - 1) {
    return false;
  }

  const payload = body.slice(0, dotIndex);
  const providedSig = body.slice(dotIndex + 1);
  const expectedSig = createHmac('sha256', signingSecret)
    .update(payload, 'utf8')
    .digest('base64url');

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }

  return timingSafeEqual(providedBuf, expectedBuf);
}

/**
 * Redacts GitHub tokens, GuitGuardX session/invite tokens, Bearer headers, and DB URL passwords.
 */
export function redactSecrets(message: string, knownSecrets: readonly string[] = []): string {
  let sanitized = message
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{12,})\b/g, '[REDACTED_TOKEN]')
    .replace(/\bggx_(sess|inv)_[A-Za-z0-9_.\-]{8,}\b/g, '[REDACTED_SECRET]')
    .replace(/\b(Bearer|token)\s+[A-Za-z0-9._\-]{8,}\b/gi, '$1 [REDACTED_TOKEN]')
    .replace(/(postgres(?:ql)?:\/\/)([^/\s@:]+):([^/\s@]+)@/gi, '$1***:***@')
    .replace(/(https?:\/\/)([^/\s@:]+):([^/\s@]+)@/gi, '$1***:***@');

  for (const secret of knownSecrets) {
    if (secret && secret.length >= 4) {
      sanitized = sanitized.split(secret).join('[REDACTED_SECRET]');
    }
  }

  return sanitized.trim();
}
