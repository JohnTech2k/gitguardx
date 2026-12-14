import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { parseServerConfig } from '../src/config/env';
import {
  generateInviteSecret,
  generateSessionToken,
  redactSecrets,
  sha256Hex,
  verifySessionTokenSignature,
} from '../src/security/secrets';
import {
  ValidationError,
  validateCreateWorkspacePayload,
  validateGithubExchangePayload,
} from '../src/http/validation';

const VALID_SECRET = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6';

describe('Stage 1: Config validation & secrets security', () => {
  it('validates development and production server configuration rules', () => {
    const dev = parseServerConfig({
      NODE_ENV: 'development',
      PORT: '9090',
      SESSION_SIGNING_SECRET: VALID_SECRET,
    });
    assert.equal(dev.port, 9090);
    assert.equal(dev.allowInsecureHttp, true);

    assert.throws(
      () => parseServerConfig({ SESSION_SIGNING_SECRET: 'too-short' }),
      /at least 32 characters/,
    );

    assert.throws(
      () =>
        parseServerConfig({
          NODE_ENV: 'production',
          SESSION_SIGNING_SECRET: VALID_SECRET,
          ALLOW_INSECURE_HTTP: 'true',
        }),
      /ALLOW_INSECURE_HTTP cannot be true in production/,
    );

    assert.throws(
      () =>
        parseServerConfig(
          {
            NODE_ENV: 'production',
            SESSION_SIGNING_SECRET: VALID_SECRET,
          },
          { requireDatabaseUrl: true },
        ),
      /DATABASE_URL is required/,
    );
  });

  it('generates verifiable HMAC session tokens and rejects tampered tokens', () => {
    const { rawToken, tokenHash } = generateSessionToken(VALID_SECRET);
    assert.equal(verifySessionTokenSignature(rawToken, VALID_SECRET), true);
    assert.equal(tokenHash, sha256Hex(rawToken));

    const tampered = `${rawToken.slice(0, -1)}${rawToken.endsWith('a') ? 'b' : 'a'}`;
    assert.equal(verifySessionTokenSignature(tampered, VALID_SECRET), false);
    assert.equal(verifySessionTokenSignature(rawToken, 'different_secret_32_characters_long_x'), false);
  });

  it('redacts GitHub tokens, session tokens, invite secrets, and DB passwords', () => {
    const { rawInviteCode } = generateInviteSecret();
    const { rawToken } = generateSessionToken(VALID_SECRET);
    const input = [
      'Auth failed for ghp_secret1234567890',
      `session=${rawToken}`,
      `invite=${rawInviteCode}`,
      'postgres://admin:super_secret_pw@db.internal:5432/gitguardx',
    ].join(' ');

    const redacted = redactSecrets(input);
    assert.equal(redacted.includes('ghp_secret1234567890'), false);
    assert.equal(redacted.includes(rawToken), false);
    assert.equal(redacted.includes(rawInviteCode), false);
    assert.equal(redacted.includes('super_secret_pw'), false);
    assert.match(redacted, /\[REDACTED_TOKEN\]/);
    assert.match(redacted, /\[REDACTED_SECRET\]/);
  });

  it('rejects source code, diff fields, and malformed payloads in validation', () => {
    assert.throws(
      () =>
        validateCreateWorkspacePayload({
          name: 'Team Repo',
          repoCanonicalId: 'github.com/org/repo',
          sourceCode: 'const secret = 1;',
        }),
      (err: unknown) => err instanceof ValidationError && /prohibited/.test(err.message),
    );

    assert.throws(
      () =>
        validateCreateWorkspacePayload({
          name: 'Team Repo',
          repoCanonicalId: 'github.com/org/repo',
          defaultTargetBranch: '../escape',
        }),
      (err: unknown) => err instanceof ValidationError,
    );

    assert.throws(
      () =>
        validateGithubExchangePayload({
          githubToken: 'ghp_validtoken12345',
          clientInstanceId: 'bad id with spaces',
        }),
      (err: unknown) => err instanceof ValidationError,
    );
  });
});
