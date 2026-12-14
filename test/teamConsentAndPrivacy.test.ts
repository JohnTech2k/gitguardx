import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { ISecretStore } from '../src/github/githubAuthService';
import { TeamAuthService } from '../src/team/teamAuthService';
import { ITeamConsentStore, TeamConsentService } from '../src/team/teamConsentService';
import {
  MAX_ACTIVITY_PATH_LENGTH,
  buildPrivateFileActivityItems,
  computeHmacPathIdentifier,
  normalizeRepoRelativePath,
  sanitizeTeamBranchName,
} from '../src/team/teamPathPrivacy';

class MemoryConsentStore implements ITeamConsentStore {
  public readonly map = new Map<string, unknown>();

  public get<T>(key: string): T | undefined {
    return this.map.get(key) as T | undefined;
  }

  public async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) {
      this.map.delete(key);
    } else {
      this.map.set(key, value);
    }
  }
}

class MemorySecretStore implements ISecretStore {
  public readonly map = new Map<string, string>();
  public async get(key: string) {
    return this.map.get(key);
  }
  public async store(key: string, value: string) {
    this.map.set(key, value);
  }
  public async delete(key: string) {
    this.map.delete(key);
  }
}

describe('Phase 4 Stage 4: Consent & Path Privacy Controls', () => {
  it('defaults sharing consent to OFF and keeps consent strictly isolated per workspace', async () => {
    const store = new MemoryConsentStore();
    const consentService = new TeamConsentService(store);

    const wsA = '11111111-1111-4111-8111-111111111111';
    const wsB = '22222222-2222-4222-8222-222222222222';

    const defaultA = consentService.getConsent(wsA);
    assert.equal(defaultA.enabled, false);
    assert.equal(defaultA.paused, false);
    assert.equal(defaultA.consentGrantedAtIso, null);
    assert.equal(consentService.hasExplicitConsent(wsA), false);
    assert.equal(consentService.canPublishForWorkspace(wsA), false);

    // Corrupted record missing consentGrantedAtIso must still fail closed.
    await store.update(`gitguard.team.consent.${wsB}`, {
      workspaceId: wsB,
      enabled: true,
      paused: false,
      consentGrantedAtIso: null,
    });
    assert.equal(consentService.hasExplicitConsent(wsB), false);
    assert.equal(consentService.canPublishForWorkspace(wsB), false);

    // Granting consent for workspace A must never transfer to workspace B.
    await consentService.grantConsent(wsA, 'relative-path', '2026-12-14T00:00:00Z');
    assert.equal(consentService.hasExplicitConsent(wsA), true);
    assert.equal(consentService.canPublishForWorkspace(wsA), true);
    assert.equal(consentService.hasExplicitConsent(wsB), false);
    assert.equal(consentService.canPublishForWorkspace(wsB), false);

    // Pausing disables publishing without losing recorded explicit consent; revoking clears it.
    await consentService.setPaused(wsA, true);
    assert.equal(consentService.hasExplicitConsent(wsA), true);
    assert.equal(consentService.canPublishForWorkspace(wsA), false);

    await consentService.revokeConsent(wsA);
    assert.equal(consentService.hasExplicitConsent(wsA), false);
    assert.equal(consentService.canPublishForWorkspace(wsA), false);
  });

  it('normalizes valid repo-relative POSIX paths and rejects traversal, absolute, drive, and oversize paths', () => {
    const repoRoot = '/home/dev/project';

    const okSimple = normalizeRepoRelativePath('src/auth/login.ts', repoRoot);
    assert.equal(okSimple.ok, true);
    if (okSimple.ok) {
      assert.equal(okSimple.normalizedPath, 'src/auth/login.ts');
    }

    const okBackslash = normalizeRepoRelativePath('src\\team\\client.ts', repoRoot);
    assert.equal(okBackslash.ok, true);
    if (okBackslash.ok) {
      assert.equal(okBackslash.normalizedPath, 'src/team/client.ts');
    }

    const rejectedCases = [
      '',
      '   ',
      '/etc/passwd',
      '~/secrets.txt',
      'C:\\repo\\src\\index.ts',
      'D:relative.ts',
      '\\\\server\\share\\file.ts',
      '../outside.ts',
      '..\\outside.ts',
      'src/../../outside.ts',
      './src/index.ts',
      'src//double.ts',
      'src/trailing/',
      '.git/config',
      'bad\x00file.ts',
      'bad\nfile.ts',
      `${'a/'.repeat(260)}end.ts`,
      'x'.repeat(MAX_ACTIVITY_PATH_LENGTH + 1),
    ];

    for (const candidate of rejectedCases) {
      const result = normalizeRepoRelativePath(candidate, repoRoot);
      assert.equal(result.ok, false, `Expected "${candidate}" to be rejected`);
    }

    assert.equal(sanitizeTeamBranchName('detached @ abc1234', 'detached', 'abc1234'), 'detached@abc1234');
    assert.equal(sanitizeTeamBranchName('feature/stage-4', 'branch', 'abc1234'), 'feature/stage-4');
  });

  it('produces deterministic HMAC blind-index IDs per key/path, differs across keys, and never falls back to plaintext', async () => {
    const secrets = new MemorySecretStore();
    const authService = new TeamAuthService(secrets);
    const workspaceId = '33333333-3333-4333-8333-333333333333';

    // Missing HMAC key -> MUST refuse instead of falling back to plaintext paths.
    const missingKeyResult = await buildPrivateFileActivityItems({
      workspaceId,
      workspaceRequiresHmac: true,
      consentPrivacyMode: 'relative-path', // even if consent says relative-path, workspace policy enforces HMAC
      candidates: [{ rawPath: 'src/index.ts', changeKind: 'modified', scope: 'working_tree' }],
      blindIndexKeyStore: authService,
    });
    assert.equal(missingKeyResult.ok, false);
    if (!missingKeyResult.ok) {
      assert.equal(missingKeyResult.reason, 'hmac-key-missing');
    }

    // Provision workspace HMAC key out-of-band in SecretStorage.
    await authService.setWorkspacePathKey(workspaceId, 'super-secret-shared-workspace-key-1234');

    const first = await buildPrivateFileActivityItems({
      workspaceId,
      workspaceRequiresHmac: true,
      consentPrivacyMode: 'hmac-blind-index',
      candidates: [
        { rawPath: 'src/index.ts', changeKind: 'modified', scope: 'working_tree' },
        { rawPath: '../escape.ts', changeKind: 'modified', scope: 'working_tree' },
      ],
      blindIndexKeyStore: authService,
    });
    const second = await buildPrivateFileActivityItems({
      workspaceId,
      workspaceRequiresHmac: true,
      consentPrivacyMode: 'hmac-blind-index',
      candidates: [{ rawPath: 'src/index.ts', changeKind: 'modified', scope: 'working_tree' }],
      blindIndexKeyStore: authService,
    });

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    if (first.ok && second.ok) {
      assert.equal(first.items.length, 1);
      assert.equal(first.rejectedCount, 1);
      assert.equal(first.items[0].isHashed, true);
      assert.ok(first.items[0].pathKey.startsWith('hmac:'));
      assert.ok(!first.items[0].pathKey.includes('src/index.ts'));
      assert.equal(first.items[0].pathKey, second.items[0].pathKey);
    }

    // Different key -> different identifier for the identical path.
    const idWithKeyA = computeHmacPathIdentifier('key-alpha-12345678', 'src/index.ts');
    const idWithKeyB = computeHmacPathIdentifier('key-beta-12345678', 'src/index.ts');
    assert.notEqual(idWithKeyA, idWithKeyB);
  });
});
